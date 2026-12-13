import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { toModelResponse } from "../src/agent/run-agent.js";
import { NotFoundError, UNHASHABLE, type ToolContext, type ToolDefinition } from "../src/gateway/index.js";
import { makeContext, makeGateway, writeNoteTool } from "./helpers.js";

// 1. Build a read tool with an empty strict schema and the given handler and timeout.
function readTool(name: string, handler: ToolDefinition["handler"], timeoutMs = 50): ToolDefinition {
  return { name, description: "test", inputSchema: z.object({}).strict(), permission: "read", timeoutMs, handler };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Gateway.execute statuses", () => {
  it("success: valid lookup_order runs the handler", async () => {
    const { gateway, traces } = makeGateway();
    const result = await gateway.execute({ name: "lookup_order", arguments: { orderId: "ORD-1042" } }, makeContext());

    expect(result).toMatchObject({
      ok: true,
      status: "success",
      toolName: "lookup_order",
      data: { orderId: "ORD-1042", status: "shipped", total: 2499 },
    });
    const [trace] = traces.list();
    expect(trace).toMatchObject({ traceId: result.traceId, status: "success", handlerInvoked: true });
    expect(trace?.errorCode).toBeUndefined();
  });

  it("unknown_tool: unregistered name", async () => {
    const { gateway, traces } = makeGateway();
    const result = await gateway.execute({ name: "delete_customer", arguments: {} }, makeContext());

    expect(result).toMatchObject({ ok: false, status: "unknown_tool", error: { code: "UNKNOWN_TOOL" } });
    expect(traces.list()[0]?.handlerInvoked).toBe(false);
  });

  it.each(["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"])(
    "unknown_tool: prototype name %s never resolves",
    async (name) => {
      const { gateway } = makeGateway();
      const result = await gateway.execute({ name, arguments: {} }, makeContext());
      expect(result.status).toBe("unknown_tool");
    },
  );

  it("unknown_tool: non-string name is rejected and sanitized", async () => {
    const { gateway, traces } = makeGateway();
    const result = await gateway.execute({ name: 42 as unknown as string, arguments: {} }, makeContext());
    expect(result.status).toBe("unknown_tool");
    expect(traces.list()[0]?.toolName).toBe("<non-string>");
  });

  it.each([
    ["wrong type", { name: "lookup_order", arguments: { orderId: 12345 } }, "orderId:"],
    ["extra field", { name: "lookup_order", arguments: { orderId: "ORD-1042", admin: true } }, "arguments:"],
    ["divide by zero", { name: "calculate", arguments: { operation: "divide", a: 1, b: 0 } }, "b:"],
    ["non-object", { name: "calculate", arguments: "1+1" }, "arguments:"],
  ])("invalid_arguments: %s", async (_label, call, prefix) => {
    const { gateway, traces } = makeGateway();
    const result = await gateway.execute(call, makeContext());

    expect(result).toMatchObject({ ok: false, status: "invalid_arguments", error: { code: "VALIDATION_ERROR" } });
    expect(result.error?.message.startsWith(prefix)).toBe(true);
    expect(traces.list()[0]?.handlerInvoked).toBe(false);
  });

  it("permission_denied: write tool as user", async () => {
    const { gateway, traces } = makeGateway([writeNoteTool]);
    const result = await gateway.execute({ name: "write_note", arguments: { text: "hi" } }, makeContext("user"));

    expect(result).toMatchObject({ ok: false, status: "permission_denied", error: { code: "PERMISSION_DENIED" } });
    expect(traces.list()[0]?.handlerInvoked).toBe(false);
  });

  it("success: write tool as admin", async () => {
    const { gateway } = makeGateway([writeNoteTool]);
    const result = await gateway.execute({ name: "write_note", arguments: { text: "hi" } }, makeContext("admin"));
    expect(result).toMatchObject({ ok: true, data: { saved: "hi" } });
  });

  it("policy runs before validation: denied caller gets permission_denied, not a schema error", async () => {
    const { gateway, traces } = makeGateway([writeNoteTool]);
    const result = await gateway.execute(
      { name: "write_note", arguments: { wrong: 1, extra: true } },
      makeContext("user"),
    );

    expect(result.status).toBe("permission_denied");
    expect(result.error?.message).not.toContain("text");
    expect(traces.list()[0]?.handlerInvoked).toBe(false);
  });

  it.each(["user", "admin"] as const)("pending_approval: issue_refund as %s never runs the handler", async (role) => {
    const handler = vi.fn();
    const refund: ToolDefinition = {
      name: "refund_spy",
      description: "test",
      inputSchema: z.object({ orderId: z.string() }).strict(),
      permission: "approval_required",
      timeoutMs: 50,
      handler,
    };
    const { gateway, traces } = makeGateway([refund]);

    const real = await gateway.execute(
      { name: "issue_refund", arguments: { orderId: "ORD-1042", reason: "Damaged" } },
      makeContext(role),
    );
    const spy = await gateway.execute({ name: "refund_spy", arguments: { orderId: "X" } }, makeContext(role));

    for (const result of [real, spy]) {
      expect(result).toMatchObject({ ok: false, status: "pending_approval", error: { code: "PENDING_APPROVAL" } });
      expect(result.approvalId).toEqual(expect.any(String));
    }
    expect(handler).not.toHaveBeenCalled();
    expect(traces.list().every((t) => !t.handlerInvoked)).toBe(true);
  });

  it("budget_exceeded: call N+1 with budget N, and rejected calls still consume budget", async () => {
    const { gateway, traces } = makeGateway();
    const context = makeContext("user", 3);

    const statuses: string[] = [];
    statuses.push((await gateway.execute({ name: "nope", arguments: {} }, context)).status);
    statuses.push((await gateway.execute({ name: "lookup_order", arguments: { orderId: 1 } }, context)).status);
    statuses.push((await gateway.execute({ name: "lookup_order", arguments: { orderId: "ORD-1042" } }, context)).status);
    statuses.push((await gateway.execute({ name: "lookup_order", arguments: { orderId: "ORD-1042" } }, context)).status);

    expect(statuses).toEqual(["unknown_tool", "invalid_arguments", "success", "budget_exceeded"]);
    expect(context.budget.remaining).toBe(0);
    expect(traces.list()).toHaveLength(4);
    expect(traces.list()[3]).toMatchObject({ status: "budget_exceeded", handlerInvoked: false });
  });

  it("budget_exceeded is checked before tool resolution", async () => {
    const { gateway } = makeGateway();
    const result = await gateway.execute({ name: "nope", arguments: {} }, makeContext("user", 0));
    expect(result.status).toBe("budget_exceeded");
  });

  it("timeout: handler that never resolves, and its signal is aborted", async () => {
    vi.useFakeTimers();
    let seen: ToolContext | undefined;
    const hang = readTool("hang", (_input, context) => {
      seen = context;
      return new Promise(() => {});
    });
    const { gateway, traces } = makeGateway([hang]);

    const pending = gateway.execute({ name: "hang", arguments: {} }, makeContext());
    await vi.advanceTimersByTimeAsync(50);
    const result = await pending;

    expect(result).toMatchObject({ ok: false, status: "timeout", error: { code: "TIMEOUT" } });
    expect(traces.list()[0]?.handlerInvoked).toBe(true);
    expect(seen?.signal.aborted).toBe(true);
  });

  it("signal is not aborted when the handler finishes in time", async () => {
    let seen: ToolContext | undefined;
    const quick = readTool("quick", (_input, context) => {
      seen = context;
      return "done";
    });
    const { gateway } = makeGateway([quick]);
    await gateway.execute({ name: "quick", arguments: {} }, makeContext());
    expect(seen?.signal.aborted).toBe(false);
    expect(Object.isFrozen(seen)).toBe(true);
  });

  it("not_found: NotFoundError message passes through", async () => {
    const { gateway } = makeGateway();
    const result = await gateway.execute({ name: "lookup_order", arguments: { orderId: "ORD-9999" } }, makeContext());
    expect(result).toMatchObject({
      ok: false,
      status: "not_found",
      error: { code: "NOT_FOUND", message: "Order ORD-9999 was not found." },
    });
  });

  it("execution_error: generic error returns the default message, internal cause stays in the trace", async () => {
    const boom = readTool("boom", () => {
      throw new Error("db password=hunter2 at /srv/app.js:12");
    });
    const { gateway, traces } = makeGateway([boom]);
    const result = await gateway.execute({ name: "boom", arguments: {} }, makeContext());

    expect(result).toMatchObject({
      ok: false,
      status: "execution_error",
      error: { code: "EXECUTION_ERROR", message: "Tool execution failed." },
    });
    expect(JSON.stringify(result)).not.toContain("hunter2");
    expect(JSON.stringify(toModelResponse(result))).not.toContain("hunter2");
    expect(traces.list()[0]?.internalError).toBe("Error: db password=hunter2 at /srv/app.js:12");
  });

  it("execution_error: async rejection and non-Error throw", async () => {
    const reject = readTool("reject", async () => {
      throw new TypeError("bad");
    });
    const raw = readTool("raw", () => {
      throw "secret string";
    });
    const { gateway, traces } = makeGateway([reject, raw]);
    await gateway.execute({ name: "reject", arguments: {} }, makeContext());
    await gateway.execute({ name: "raw", arguments: {} }, makeContext());

    expect(traces.list().map((t) => t.internalError)).toEqual([
      "TypeError: bad",
      "Non-Error value thrown (string)",
    ]);
  });

  it("execution_error: internalError is redacted with the configured redactor", async () => {
    const boom = readTool("boom", () => {
      throw new Error("key=sk-live-123 failed");
    });
    const { gateway, traces } = makeGateway([boom], {
      redact: (text) => text.split("sk-live-123").join("[redacted]"),
    });
    await gateway.execute({ name: "boom", arguments: {} }, makeContext());
    expect(traces.list()[0]?.internalError).toBe("Error: key=[redacted] failed");
  });

  it("execution_error: a throwing redactor drops the internal text", async () => {
    const boom = readTool("boom", () => {
      throw new Error("sk-live-123");
    });
    const { gateway, traces } = makeGateway([boom], {
      redact: () => {
        throw new Error("redactor broke");
      },
    });
    await gateway.execute({ name: "boom", arguments: {} }, makeContext());
    expect(traces.list()[0]?.internalError).toBe("[redaction failed]");
  });

  it("execution_error: internal gateway failure (budget throws) still produces a trace", async () => {
    const { gateway, traces } = makeGateway();
    const context = makeContext();
    vi.spyOn(context.budget, "tryConsume").mockImplementation(() => {
      throw new Error("budget store down");
    });
    const result = await gateway.execute({ name: "lookup_order", arguments: { orderId: "ORD-1042" } }, context);

    expect(result.status).toBe("execution_error");
    expect(traces.list()[0]).toMatchObject({
      status: "execution_error",
      handlerInvoked: false,
      internalError: "Error: budget store down",
    });
  });
});

describe("Gateway traces", () => {
  it("argsHash is stable across key order and differs for different arguments", async () => {
    const { gateway, traces } = makeGateway();
    const context = makeContext();
    await gateway.execute({ name: "calculate", arguments: { operation: "add", a: 1, b: 2 } }, context);
    await gateway.execute({ name: "calculate", arguments: { b: 2, a: 1, operation: "add" } }, context);
    await gateway.execute({ name: "calculate", arguments: { operation: "add", a: 1, b: 3 } }, context);

    const [first, second, third] = traces.list().map((t) => t.argsHash);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });

  it("argsHash is 'unhashable' for circular arguments, and the call is still traced", async () => {
    const { gateway, traces } = makeGateway();
    const args: Record<string, unknown> = {};
    args.self = args;
    const result = await gateway.execute({ name: "lookup_order", arguments: args }, makeContext());
    expect(result.status).toBe("invalid_arguments");
    expect(traces.list()[0]?.argsHash).toBe(UNHASHABLE);
  });

  it("long tool names are truncated to 64 characters in traces and results", async () => {
    const { gateway, traces } = makeGateway();
    const result = await gateway.execute({ name: "x".repeat(500), arguments: {} }, makeContext());
    const name = traces.list()[0]?.toolName ?? "";

    expect(name).toHaveLength(64);
    expect(name.endsWith("...")).toBe(true);
    expect(result.toolName).toBe(name);
  });

  it("control characters in tool names are replaced", async () => {
    const { gateway, traces } = makeGateway();
    await gateway.execute({ name: 'a\n{"status":"success"}\r', arguments: {} }, makeContext());
    expect(traces.list()[0]?.toolName).toBe('a?{"status":"success"}?');
  });

  it("stores a copy of each trace and filters by run", async () => {
    const { gateway, traces } = makeGateway();
    await gateway.execute({ name: "nope", arguments: {} }, makeContext("user", 5, "run-a"));
    await gateway.execute({ name: "nope", arguments: {} }, makeContext("user", 5, "run-b"));

    expect(traces.list("run-a")).toHaveLength(1);
    expect(traces.list()).toHaveLength(2);
    const copy = traces.list()[0];
    if (copy) {
      copy.status = "success";
    }
    expect(traces.list()[0]?.status).toBe("unknown_tool");
  });
});

describe("NotFoundError", () => {
  it("carries its name and message", () => {
    const error = new NotFoundError("missing");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("NotFoundError");
    expect(error.message).toBe("missing");
  });
});

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ApprovalQueue, type ToolContext, type ToolDefinition } from "../src/gateway/index.js";
import { makeClockedQueue, makeContext, makeGateway } from "./helpers.js";

// 1. Build an approval-required tool whose handler is a spy returning the validated input.
function spyRefundTool() {
  const handler = vi.fn((input: { orderId: string }, _context: ToolContext) => ({ refunded: input.orderId }));
  const tool: ToolDefinition = {
    name: "refund_spy",
    description: "test",
    inputSchema: z.object({ orderId: z.string().min(1) }).strict(),
    permission: "approval_required",
    timeoutMs: 50,
    handler,
  };
  return { tool, handler };
}

// 1. Create a gateway with the spy refund tool and an optional approval queue.
// 2. Park one refund request as a user and return everything a test needs.
async function parkOne(queue?: ApprovalQueue) {
  const { tool, handler } = spyRefundTool();
  const setup = makeGateway([tool], queue ? { approvals: queue } : {});
  const parked = await setup.gateway.execute(
    { name: "refund_spy", arguments: { orderId: "ORD-1042" } },
    makeContext("user", 5, "run-approval"),
  );
  return { ...setup, handler, parked, approvalId: parked.approvalId ?? "" };
}

describe("approval flow", () => {
  it("parks a valid approval-required call without running it", async () => {
    const { gateway, handler, parked } = await parkOne();

    expect(parked.status).toBe("pending_approval");
    expect(handler).not.toHaveBeenCalled();
    const [pending] = gateway.pendingApprovals();
    expect(pending).toMatchObject({
      approvalId: parked.approvalId,
      traceId: parked.traceId,
      toolName: "refund_spy",
      arguments: { orderId: "ORD-1042" },
      context: { runId: "run-approval", callerRole: "user" },
    });
  });

  it("invalid arguments never reach the queue", async () => {
    const { gateway } = makeGateway();
    const result = await gateway.execute(
      { name: "issue_refund", arguments: { orderId: "bad", reason: "x" } },
      makeContext(),
    );
    expect(result.status).toBe("invalid_arguments");
    expect(result.approvalId).toBeUndefined();
    expect(gateway.pendingApprovals()).toHaveLength(0);
  });

  it("approve as admin runs the handler once and links the trace to the parking trace", async () => {
    const { gateway, traces, handler, parked, approvalId } = await parkOne();
    const result = await gateway.approve(approvalId, "admin");

    expect(result).toMatchObject({ ok: true, status: "success", data: { refunded: "ORD-1042" }, approvalId });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[1]).toMatchObject({ runId: "run-approval", callerRole: "user" });
    const decision = traces.list().find((t) => t.traceId === result.traceId);
    expect(decision).toMatchObject({
      runId: "run-approval",
      toolName: "refund_spy",
      callerRole: "user",
      approverRole: "admin",
      parentTraceId: parked.traceId,
      approvalId,
      handlerInvoked: true,
      status: "success",
    });
    expect(decision?.argsHash).toBe(traces.list()[0]?.argsHash);
    expect(gateway.pendingApprovals()).toHaveLength(0);
  });

  it("the real issue_refund executes only after approval and returns a simulated refund", async () => {
    const { gateway } = makeGateway();
    const parked = await gateway.execute(
      { name: "issue_refund", arguments: { orderId: "ORD-1042", reason: "Damaged" } },
      makeContext(),
    );
    const result = await gateway.approve(parked.approvalId ?? "", "admin");
    expect(result.data).toEqual({
      orderId: "ORD-1042",
      amount: 2499,
      reason: "Damaged",
      refunded: true,
      simulated: true,
    });
  });

  it("an approved refund for an unknown order returns not_found", async () => {
    const { gateway } = makeGateway();
    const parked = await gateway.execute(
      { name: "issue_refund", arguments: { orderId: "ORD-9999", reason: "Damaged" } },
      makeContext(),
    );
    const result = await gateway.approve(parked.approvalId ?? "", "admin");
    expect(result.status).toBe("not_found");
  });

  it("a user cannot approve, and the approval stays pending", async () => {
    const { gateway, handler, approvalId } = await parkOne();
    const denied = await gateway.approve(approvalId, "user");

    expect(denied).toMatchObject({ ok: false, status: "permission_denied" });
    expect(handler).not.toHaveBeenCalled();
    expect(gateway.pendingApprovals()).toHaveLength(1);
    expect((await gateway.approve(approvalId, "admin")).status).toBe("success");
  });

  it("double approve: the second call is approval_not_found and the handler runs once", async () => {
    const { gateway, handler, approvalId } = await parkOne();
    const [first, second] = await Promise.all([
      gateway.approve(approvalId, "admin"),
      gateway.approve(approvalId, "admin"),
    ]);

    expect(first.status).toBe("success");
    expect(second.status).toBe("approval_not_found");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("reject records the reason and never runs the handler; the approval is then gone", async () => {
    const { gateway, traces, handler, parked, approvalId } = await parkOne();
    const result = await gateway.reject(approvalId, "admin", "Not eligible\nfor refund");

    expect(result).toMatchObject({ ok: false, status: "approval_rejected", error: { code: "APPROVAL_REJECTED" } });
    expect(handler).not.toHaveBeenCalled();
    expect(traces.list().at(-1)).toMatchObject({
      status: "approval_rejected",
      handlerInvoked: false,
      parentTraceId: parked.traceId,
      approverRole: "admin",
      rejectionReason: "Not eligible?for refund",
    });
    expect((await gateway.approve(approvalId, "admin")).status).toBe("approval_not_found");
  });

  it("a user cannot reject", async () => {
    const { gateway, approvalId } = await parkOne();
    expect((await gateway.reject(approvalId, "user", "no")).status).toBe("permission_denied");
    expect(gateway.pendingApprovals()).toHaveLength(1);
  });

  it("expired approvals cannot be approved and drop out of the pending list", async () => {
    const { queue, advance } = makeClockedQueue(1000);
    const { gateway, traces, handler, approvalId } = await parkOne(queue);

    advance(999);
    expect(gateway.pendingApprovals()).toHaveLength(1);
    advance(1);
    const result = await gateway.approve(approvalId, "admin");

    expect(result.status).toBe("approval_expired");
    expect(handler).not.toHaveBeenCalled();
    expect(traces.list().at(-1)).toMatchObject({ status: "approval_expired", handlerInvoked: false });
    expect(gateway.pendingApprovals()).toHaveLength(0);
    expect((await gateway.approve(approvalId, "admin")).status).toBe("approval_not_found");
  });

  it("unknown approval ID is traced with placeholder subject fields", async () => {
    const { gateway, traces } = makeGateway();
    const result = await gateway.approve("no-such-id", "admin");

    expect(result.status).toBe("approval_not_found");
    expect(traces.list()[0]).toMatchObject({
      runId: "none",
      toolName: "none",
      argsHash: "none",
      approvalId: "no-such-id",
      approverRole: "admin",
      handlerInvoked: false,
    });
  });

  it("mutating the original arguments after parking does not change what is approved", async () => {
    const { tool, handler } = spyRefundTool();
    const { gateway } = makeGateway([tool]);
    const args = { orderId: "ORD-1042" };
    const parked = await gateway.execute({ name: "refund_spy", arguments: args }, makeContext());
    args.orderId = "ORD-6666";

    await gateway.approve(parked.approvalId ?? "", "admin");
    expect(handler.mock.calls[0]?.[0]).toEqual({ orderId: "ORD-1042" });
  });

  it("approval does not consume the requester's run budget", async () => {
    const { tool } = spyRefundTool();
    const { gateway } = makeGateway([tool]);
    const context = makeContext("user", 1);
    const parked = await gateway.execute({ name: "refund_spy", arguments: { orderId: "A" } }, context);
    expect(context.budget.remaining).toBe(0);
    expect((await gateway.approve(parked.approvalId ?? "", "admin")).status).toBe("success");
  });
});

describe("ApprovalQueue", () => {
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("rejects ttlMs %s", (ttl) => {
    expect(() => new ApprovalQueue(ttl)).toThrow();
  });

  it("freezes entries and consumes them once", () => {
    const queue = new ApprovalQueue();
    const approval = queue.park({
      traceId: "t",
      toolName: "x",
      arguments: { a: 1 },
      argsHash: "h",
      context: { runId: "r", callerRole: "user" },
    });

    expect(Object.isFrozen(approval)).toBe(true);
    expect(queue.lookup(approval.approvalId).state).toBe("pending");
    expect(queue.consume(approval.approvalId)).toBe(true);
    expect(queue.consume(approval.approvalId)).toBe(false);
    expect(queue.lookup(approval.approvalId).state).toBe("not_found");
  });
});

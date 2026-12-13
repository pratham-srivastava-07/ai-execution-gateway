import {
  FunctionCallingConfigMode,
  type Content,
  type FunctionCall,
  type GenerateContentParameters,
  type GoogleGenAI,
} from "@google/genai";
import { describe, expect, it, vi } from "vitest";
import {
  BUDGET_EXHAUSTED_NOTICE,
  runAgent,
  toFunctionDeclarations,
  toModelResponse,
} from "../src/agent/run-agent.js";
import type { Gateway, GatewayResult } from "../src/gateway/index.js";
import { mvpTools } from "../src/tools/index.js";
import { makeContext, makeGateway } from "./helpers.js";

type FakeResponse = { functionCalls?: FunctionCall[]; text?: string; candidates?: { content: Content }[] };

// 1. Build a model response that proposes the given function calls.
function callsResponse(...calls: FunctionCall[]): FakeResponse {
  return {
    functionCalls: calls,
    candidates: [{ content: { role: "model", parts: calls.map((functionCall) => ({ functionCall })) } }],
  };
}

// 1. Build a model response that contains only text.
function textResponse(text: string): FakeResponse {
  return { text, candidates: [{ content: { role: "model", parts: [{ text }] } }] };
}

// 1. Create a fake Gemini client whose generateContent returns (or throws) the queued items in order.
// 2. Snapshot each request's contents, since the agent keeps mutating the same array.
function fakeAi(queue: Array<FakeResponse | Error>) {
  const requests: GenerateContentParameters[] = [];
  const generateContent = vi.fn(async (request: GenerateContentParameters) => {
    requests.push(structuredClone(request));
    const next = queue.shift();
    if (!next) {
      throw new Error("No fake response queued");
    }
    if (next instanceof Error) {
      throw next;
    }
    return next;
  });
  return { ai: { models: { generateContent } } as unknown as GoogleGenAI, generateContent, requests };
}

// 1. Collect every functionResponse part from a request's contents.
function functionResponses(request: GenerateContentParameters | undefined) {
  const contents = (request?.contents ?? []) as Content[];
  return contents.flatMap((c) => c.parts ?? []).flatMap((p) => (p.functionResponse ? [p.functionResponse] : []));
}

// 1. Run the agent with a real gateway and the MVP tools, using the given fake client and budget.
async function run(ai: GoogleGenAI, budget = 5) {
  const { gateway, traces } = makeGateway();
  const result = await runAgent({
    ai,
    model: "test-model",
    gateway,
    tools: mvpTools,
    context: makeContext("user", budget),
    task: "Do the thing",
  });
  return { result, traces, gateway };
}

describe("runAgent", () => {
  it("returns final text when the model answers without tools", async () => {
    const { ai } = fakeAi([textResponse("All done.")]);
    const { result } = await run(ai);
    expect(result).toEqual({ stopReason: "final_text", finalText: "All done." });
  });

  it("routes a tool call through the gateway and sends back only {ok, data}", async () => {
    const { ai, requests } = fakeAi([
      callsResponse({ id: "c1", name: "lookup_order", args: { orderId: "ORD-1042" } }),
      textResponse("Shipped."),
    ]);
    const { result, traces } = await run(ai);

    expect(result.stopReason).toBe("final_text");
    expect(traces.list()).toHaveLength(1);
    expect(functionResponses(requests[1])).toEqual([
      {
        id: "c1",
        name: "lookup_order",
        response: { ok: true, data: { orderId: "ORD-1042", status: "shipped", total: 2499 } },
      },
    ]);
  });

  it("a refund proposal is parked; the model sees only the submitted-for-approval message", async () => {
    const { ai, requests } = fakeAi([
      callsResponse({ name: "issue_refund", args: { orderId: "ORD-1042", reason: "Damaged" } }),
      textResponse("Submitted."),
    ]);
    const { gateway } = await run(ai);

    const [response] = functionResponses(requests[1]);
    expect(response?.response).toEqual({
      ok: false,
      error: { message: "Submitted for approval. The action has not been executed." },
    });
    expect(JSON.stringify(requests[1])).not.toContain(gateway.pendingApprovals()[0]?.approvalId ?? "missing");
  });

  it("on budget exhaustion makes one tool-free summary call and returns its text", async () => {
    const { ai, requests, generateContent } = fakeAi([
      callsResponse(
        { name: "lookup_order", args: { orderId: "ORD-1042" } },
        { name: "lookup_order", args: { orderId: "ORD-1043" } },
      ),
      textResponse("I could only look up ORD-1042."),
    ]);
    const { result } = await run(ai, 1);

    expect(result).toEqual({ stopReason: "budget_exhausted", finalText: "I could only look up ORD-1042." });
    expect(generateContent).toHaveBeenCalledTimes(2);
    const summary = requests[1];
    expect(summary?.config?.toolConfig?.functionCallingConfig?.mode).toBe(FunctionCallingConfigMode.NONE);
    const lastTurn = (summary?.contents as Content[]).at(-1);
    expect(lastTurn?.parts?.at(-1)).toEqual({ text: BUDGET_EXHAUSTED_NOTICE });
    expect(functionResponses(summary).map((r) => r.response?.ok)).toEqual([true, false]);
  });

  it("budget exhaustion still stops cleanly when the summary call fails", async () => {
    const { ai } = fakeAi([
      callsResponse({ name: "lookup_order", args: { orderId: "ORD-1042" } }),
      new Error("503 UNAVAILABLE"),
    ]);
    const { result } = await run(ai, 0);
    expect(result).toEqual({
      stopReason: "budget_exhausted",
      errorMessage: "Gemini summary request failed: 503 UNAVAILABLE",
    });
  });

  it("stops with provider_error when the Gemini request fails", async () => {
    const { ai } = fakeAi([new Error("503 UNAVAILABLE")]);
    const { result } = await run(ai);
    expect(result).toEqual({ stopReason: "provider_error", errorMessage: "Gemini request failed: 503 UNAVAILABLE" });
  });

  it("stops with gateway_error when the gateway itself throws", async () => {
    const { ai } = fakeAi([callsResponse({ name: "lookup_order", args: { orderId: "ORD-1042" } })]);
    const gateway = {
      execute: vi.fn(async () => {
        throw new Error("gateway down");
      }),
    } as unknown as Gateway;
    const result = await runAgent({
      ai,
      model: "m",
      gateway,
      tools: mvpTools,
      context: makeContext(),
      task: "t",
    });
    expect(result).toEqual({ stopReason: "gateway_error", errorMessage: 'Gateway failed on "lookup_order": gateway down' });
  });

  it("stops with max_turns when the model keeps calling tools", async () => {
    const call = callsResponse({ name: "calculate", args: { operation: "add", a: 1, b: 1 } });
    const { ai } = fakeAi([call, call, call, call, call]);
    const { result } = await run(ai, 10);
    expect(result).toEqual({ stopReason: "max_turns" });
  });
});

describe("toModelResponse", () => {
  it("hides status, trace ID, error code, and approval ID", () => {
    const result: GatewayResult = {
      ok: false,
      toolName: "issue_refund",
      status: "pending_approval",
      error: { code: "PENDING_APPROVAL", message: "Submitted for approval. The action has not been executed." },
      traceId: "trace-123",
      approvalId: "approval-456",
    };
    const response = toModelResponse(result);
    expect(response).toEqual({ ok: false, error: { message: result.error?.message } });
    const text = JSON.stringify(response);
    for (const hidden of ["trace-123", "approval-456", "PENDING_APPROVAL", "pending_approval"]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("returns only data on success", () => {
    expect(
      toModelResponse({ ok: true, toolName: "x", status: "success", data: { a: 1 }, traceId: "t" }),
    ).toEqual({ ok: true, data: { a: 1 } });
  });
});

describe("toFunctionDeclarations", () => {
  it("declares every tool from its Zod schema without $schema", () => {
    const declarations = toFunctionDeclarations(mvpTools);
    expect(declarations.map((d) => d.name)).toEqual(["calculate", "lookup_order", "issue_refund"]);
    for (const declaration of declarations) {
      expect(declaration.parametersJsonSchema).not.toHaveProperty("$schema");
      expect(declaration.parametersJsonSchema).toMatchObject({ type: "object", additionalProperties: false });
    }
  });
});

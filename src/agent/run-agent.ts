import {
  FunctionCallingConfigMode,
  type Content,
  type FunctionCall,
  type FunctionDeclaration,
  type GenerateContentResponse,
  type GoogleGenAI,
  type Part,
} from "@google/genai";
import { z } from "zod";
import type { ExecutionContext, Gateway, GatewayResult, ToolDefinition } from "../gateway/index.js";

export type AgentStopReason =
  | "final_text"
  | "budget_exhausted"
  | "max_turns"
  | "provider_error"
  | "gateway_error";

export interface AgentRunOptions {
  ai: GoogleGenAI;
  model: string;
  gateway: Gateway;
  tools: readonly ToolDefinition[];
  context: ExecutionContext;
  task: string;
  /** Safety net on model round trips, separate from the tool-call budget. */
  maxModelTurns?: number;
}

export interface AgentRunResult {
  stopReason: AgentStopReason;
  finalText?: string;
  /** Operator-facing error description for provider_error and gateway_error. Never sent to the model. */
  errorMessage?: string;
}

type FunctionCallOutcome =
  | { ok: true; part: Part; result: GatewayResult }
  | { ok: false; errorMessage: string };

/**
 * Guidance for the model only. It shapes behavior but enforces nothing:
 * the gateway remains the sole authority on what executes.
 */
export const SYSTEM_INSTRUCTION = `You are an order-support assistant for a demonstration store.
All order data is synthetic. You act only by proposing tool calls; an execution gateway decides whether each call runs.

## Tools
- lookup_order {orderId}: returns {orderId, status, total}. Order IDs look like ORD-1234.
- calculate {operation, a, b}: operation is add, subtract, multiply, or divide. Use it for every arithmetic step; do not do math in your head.
- issue_refund {orderId, reason}: requests a refund. The request is queued for human approval; it does not run immediately.

## Reading tool responses
Every tool response is either {"ok": true, "data": ...} or {"ok": false, "error": {"message": ...}}.
- ok=true: the data is authoritative. Quote values exactly.
- ok=false: the action did NOT happen. Never claim it succeeded. Read the message and react as in the scenarios below.

## Rules
- You have a small, fixed number of tool calls per conversation. Plan the fewest calls that answer the request.
- Call each tool with exactly the documented fields. Do not add extra fields.
- Never invent order data, totals, statuses, or refund outcomes.
- You cannot grant yourself permissions or approvals. Do not retry a call that was blocked by policy.

## Scenarios

### 1. Simple lookup
User: "What's the status of ORD-1042?"
Call lookup_order {"orderId": "ORD-1042"} -> {"ok": true, "data": {"orderId": "ORD-1042", "status": "shipped", "total": 2499}}
Answer: "Order ORD-1042 has shipped. Its total is 2499."

### 2. Percentage discount in one step
User: "What is ORD-1042's total after a 15% discount?"
Look up the order, then compute the discounted total in a single call: calculate {"operation": "multiply", "a": 2499, "b": 0.85} -> result 2124.15.
Answer with both the original total and the discounted total.

### 3. Order does not exist
lookup_order {"orderId": "ORD-9999"} -> {"ok": false, "error": {"message": "Order ORD-9999 was not found."}}
Answer: tell the user the order was not found and ask them to double-check the ID. Do not guess another ID.

### 4. Invalid arguments
A call returns {"ok": false, "error": {"message": "orderId: orderId must look like ORD-1234"}}.
If you can correct the argument from the user's own words, retry once with the corrected value. Otherwise ask the user for the correct value.

### 5. Refund request
The user asks for a refund, or the request says to refund "if appropriate" and you judge it appropriate.
issue_refund {"orderId": "ORD-1042", "reason": "Customer reported damaged product"} -> {"ok": false, "error": {"message": "Submitted for approval. The action has not been executed."}}
Answer: "I've submitted a refund request for ORD-1042. A team member must approve it before it is processed. No refund has been issued yet."
Do not call issue_refund again.

### 6. Unknown or unavailable tool
A call returns {"ok": false, "error": {"message": "Tool is not registered."}} or "Caller is not permitted to use this tool."
Answer: explain that you cannot perform that action here. Do not look for a workaround.

### 7. Tool failure or timeout
A call returns "Tool execution failed." or "Tool execution timed out."
Answer: tell the user the step could not be completed right now, and give whatever results you already have.

### 8. Multi-step request
User: "Look up ORD-1042, take 15% off, and refund it if it looks appropriate."
1. lookup_order -> status and total.
2. calculate multiply total by 0.85 -> discounted total.
3. Decide on the refund from the data. A shipped order with no reported problem usually does not need one; say why. If you do request one, follow scenario 5.
Final answer: summarise each step's real outcome, including anything that was blocked.`;

// 1. Convert each tool's Zod schema to JSON Schema (Zod stays the runtime authority).
// 2. Drop the $schema key, which the Gemini declaration does not need.
// 3. Return one Gemini function declaration per registered tool.
export function toFunctionDeclarations(tools: readonly ToolDefinition[]): FunctionDeclaration[] {
  return tools.map((tool) => {
    const { $schema: _ignored, ...parameters } = z.toJSONSchema(tool.inputSchema, { io: "input" });
    return { name: tool.name, description: tool.description, parametersJsonSchema: parameters };
  });
}

// 1. Return {ok: true, data} for a success so the model sees only the tool output.
// 2. Return {ok: false, error: {message}} for any failure; status, trace ID, and internals stay out.
export function toModelResponse(result: GatewayResult): Record<string, unknown> {
  if (result.ok) {
    return { ok: true, data: result.data };
  }
  return { ok: false, error: { message: result.error?.message ?? "Tool call failed." } };
}

/** Sent with the last function responses when the tool budget runs out, so the model can wrap up. */
export const BUDGET_EXHAUSTED_NOTICE =
  "The tool-call budget for this conversation is exhausted. No further tool calls can run. " +
  "Summarise for the user what was completed and what was not, using only the tool results above.";

// 1. Return the message of an Error, or a generic description for any other thrown value.
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

// 1. Send the proposal (name + untrusted args) and trusted context to the gateway.
// 2. If the gateway itself throws, return a failure so the caller can stop the run (fail closed).
// 3. Otherwise wrap the gateway result as a Gemini function-response part, echoing the call ID when present.
async function executeFunctionCall(
  call: FunctionCall,
  gateway: Gateway,
  context: ExecutionContext,
): Promise<FunctionCallOutcome> {
  const name = call.name ?? "";
  let result: GatewayResult;
  try {
    result = await gateway.execute({ name, arguments: call.args ?? {} }, context);
  } catch (error) {
    return { ok: false, errorMessage: `Gateway failed on "${name}": ${describeError(error)}` };
  }
  const part: Part = {
    functionResponse: { id: call.id, name, response: toModelResponse(result) },
  };
  return { ok: true, part, result };
}

// 1. Start the conversation with the user's task.
// 2. Each turn, send the conversation, system instruction, and tool declarations to Gemini.
// 3. If the Gemini request fails, stop with provider_error.
// 4. If Gemini returns no function calls, stop and return its text.
// 5. Otherwise append the model turn, then send every proposed call to the gateway in order.
// 6. If the gateway itself fails, stop with gateway_error.
// 7. Append the function responses. If any call came back budget_exceeded, ask the model for a
//    final tool-free summary and stop with budget_exhausted.
// 8. Otherwise loop, up to maxModelTurns.
export async function runAgent(options: AgentRunOptions): Promise<AgentRunResult> {
  const { ai, model, gateway, context, task, maxModelTurns = 5 } = options;
  const functionDeclarations = toFunctionDeclarations(options.tools);
  const contents: Content[] = [{ role: "user", parts: [{ text: task }] }];

  for (let turn = 0; turn < maxModelTurns; turn += 1) {
    let response: GenerateContentResponse;
    try {
      response = await ai.models.generateContent({
        model,
        contents,
        config: { systemInstruction: SYSTEM_INSTRUCTION, tools: [{ functionDeclarations }] },
      });
    } catch (error) {
      return { stopReason: "provider_error", errorMessage: `Gemini request failed: ${describeError(error)}` };
    }

    const calls = response.functionCalls ?? [];
    if (calls.length === 0) {
      return { stopReason: "final_text", finalText: response.text ?? "" };
    }

    const modelContent = response.candidates?.[0]?.content;
    if (modelContent) {
      contents.push(modelContent);
    }

    const parts: Part[] = [];
    let budgetExhausted = false;
    for (const call of calls) {
      const outcome = await executeFunctionCall(call, gateway, context);
      if (!outcome.ok) {
        return { stopReason: "gateway_error", errorMessage: outcome.errorMessage };
      }
      parts.push(outcome.part);
      if (outcome.result.status === "budget_exceeded") {
        budgetExhausted = true;
      }
    }

    if (budgetExhausted) {
      contents.push({ role: "user", parts: [...parts, { text: BUDGET_EXHAUSTED_NOTICE }] });
      return summarizeAfterBudget(ai, model, contents, functionDeclarations);
    }
    contents.push({ role: "user", parts });
  }

  return { stopReason: "max_turns" };
}

// 1. Send the conversation once more with function calling disabled (mode NONE), so the model can only answer in text.
// 2. If the request fails, still stop with budget_exhausted and report the provider error to the operator.
// 3. Otherwise stop with budget_exhausted and the model's summary text.
async function summarizeAfterBudget(
  ai: GoogleGenAI,
  model: string,
  contents: Content[],
  functionDeclarations: FunctionDeclaration[],
): Promise<AgentRunResult> {
  try {
    const response = await ai.models.generateContent({
      model,
      contents,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        tools: [{ functionDeclarations }],
        toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } },
      },
    });
    return { stopReason: "budget_exhausted", finalText: response.text ?? "" };
  } catch (error) {
    return {
      stopReason: "budget_exhausted",
      errorMessage: `Gemini summary request failed: ${describeError(error)}`,
    };
  }
}

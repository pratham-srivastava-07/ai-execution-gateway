import { z } from "zod";
import {
  ApprovalQueue,
  Gateway,
  RunBudget,
  ToolRegistry,
  TraceCollector,
  type CallerRole,
  type ExecutionContext,
  type GatewayOptions,
  type ToolDefinition,
} from "../src/gateway/index.js";
import { mvpTools } from "../src/tools/index.js";

/** A write-classified tool used to exercise the write row of the policy matrix. */
export const writeNoteTool: ToolDefinition = {
  name: "write_note",
  description: "Test-only write tool.",
  inputSchema: z.object({ text: z.string().min(1) }).strict(),
  permission: "write",
  timeoutMs: 100,
  handler: ({ text }: { text: string }) => ({ saved: text }),
};

// 1. Build a trusted execution context with a fixed run ID, the given role, and its own budget.
export function makeContext(role: CallerRole = "user", budget = 10, runId = "run-test"): ExecutionContext {
  return { runId, callerRole: role, budget: new RunBudget(budget) };
}

// 1. Register the MVP tools plus any extra test tools.
// 2. Create a fresh trace collector and gateway with the given options.
// 3. Return all three so tests can inspect traces.
export function makeGateway(extraTools: readonly ToolDefinition[] = [], options: GatewayOptions = {}) {
  const registry = new ToolRegistry([...mvpTools, ...extraTools]);
  const traces = new TraceCollector();
  const gateway = new Gateway(registry, traces, options);
  return { gateway, traces, registry };
}

// 1. Create an approval queue whose clock is a mutable number, so tests can move time forward.
// 2. Return the queue and a function that advances the clock.
export function makeClockedQueue(ttlMs = 1000) {
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const queue = new ApprovalQueue(ttlMs, () => now);
  return {
    queue,
    // 1. Move the fake clock forward by the given number of milliseconds.
    advance(ms: number) {
      now += ms;
    },
  };
}

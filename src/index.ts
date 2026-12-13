import { randomUUID } from "node:crypto";
import { GoogleGenAI } from "@google/genai";
import { runAgent } from "./agent/run-agent.js";
import { loadConfig, type AppConfig } from "./config/env.js";
import {
  Gateway,
  RunBudget,
  TraceCollector,
  type CallerRole,
  type ExecutionContext,
  type ToolCall,
} from "./gateway/index.js";
import { createDefaultRegistry, mvpTools } from "./tools/index.js";

const DEMO_TASK =
  "Look up order ORD-1042, calculate a 15% discount on its total, and then issue a refund if it looks appropriate.";

/** Deterministic proposals covering the policy boundaries, independent of model behavior. */
const SCRIPTED_CALLS: readonly ToolCall[] = [
  { name: "lookup_order", arguments: { orderId: "ORD-1042" } },
  { name: "delete_customer", arguments: { customerId: "C-123" } },
  { name: "lookup_order", arguments: { orderId: 12345 } },
  { name: "issue_refund", arguments: { orderId: "ORD-1042", reason: "Damaged product" } },
  { name: "lookup_order", arguments: { orderId: "ORD-1043" } },
];
const SCRIPTED_BUDGET = 4;
/** Trusted role of the operator who decides parked approvals in the demo. Not the model, not the caller. */
const DEMO_APPROVER_ROLE: CallerRole = "admin";

/** Secret values to scrub from any printed error. Filled once config is loaded. */
const secretsToRedact: string[] = [];

// 1. Replace every known secret value in the text with "[redacted]".
function redactSecrets(text: string): string {
  let redacted = text;
  for (const secret of secretsToRedact) {
    redacted = redacted.split(secret).join("[redacted]");
  }
  return redacted;
}

// 1. Take the message of an Error, or a generic description for any other thrown value.
// 2. Redact every known secret value from it.
function safeErrorMessage(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : "Unknown error");
}

// 1. Register a handler for unhandled promise rejections and one for uncaught exceptions.
// 2. Each prints only a redacted message (no stack, no environment) and marks the process as failed.
// 3. The uncaught-exception handler exits, since process state is no longer trustworthy.
function installGlobalErrorHandlers(): void {
  process.on("unhandledRejection", (reason: unknown) => {
    console.error(`Unhandled rejection: ${safeErrorMessage(reason)}`);
    process.exitCode = 1;
  });
  process.on("uncaughtException", (error: Error) => {
    console.error(`Uncaught exception: ${safeErrorMessage(error)}`);
    process.exit(1);
  });
}

// 1. Find a "--role <value>" pair in the CLI arguments.
// 2. Default to "user" when absent; throw if the value is not a known role.
function parseRole(argv: readonly string[]): CallerRole {
  const index = argv.indexOf("--role");
  if (index === -1) {
    return "user";
  }
  const value = argv[index + 1];
  if (value === "user" || value === "admin") {
    return value;
  }
  throw new Error('--role must be "user" or "admin"');
}

// 1. Build a fresh execution context with a new run ID, the trusted role, and its own budget.
function createContext(prefix: string, callerRole: CallerRole, maxAttempts: number): ExecutionContext {
  return { runId: `${prefix}-${randomUUID().slice(0, 8)}`, callerRole, budget: new RunBudget(maxAttempts) };
}

// 1. Print a section heading.
// 2. Print one JSON line per trace recorded for the given run.
function printTraces(traces: TraceCollector, runId: string): void {
  console.log(`\nTraces for ${runId}:`);
  for (const trace of traces.list(runId)) {
    console.log(JSON.stringify(trace));
  }
}

// 1. Skip with a clear message when GEMINI_API_KEY is not set.
// 2. Create a run context with the configured tool-call budget.
// 3. Run the Gemini agent loop on the demo task through the gateway.
// 4. Print the stop reason, the final model text or redacted error message, and the run's traces.
async function runLiveDemo(config: AppConfig, gateway: Gateway, traces: TraceCollector, role: CallerRole) {
  console.log("=== Part 1: live Gemini run ===");
  if (!config.geminiApiKey) {
    console.log("GEMINI_API_KEY is not set. Skipping the live run (see .env.example).");
    return;
  }

  const context = createContext("run-live", role, config.maxToolCalls);
  console.log(`runId=${context.runId} role=${role} model=${config.geminiModel} budget=${config.maxToolCalls}`);
  console.log(`Task: ${DEMO_TASK}`);

  const result = await runAgent({
    ai: new GoogleGenAI({ apiKey: config.geminiApiKey }),
    model: config.geminiModel,
    gateway,
    tools: mvpTools,
    context,
    task: DEMO_TASK,
  });

  console.log(`\nStop reason: ${result.stopReason}`);
  if (result.errorMessage !== undefined) {
    console.log(`Error: ${safeErrorMessage(new Error(result.errorMessage))}`);
  }
  if (result.finalText !== undefined) {
    console.log(`Final response:\n${result.finalText}`);
  }
  printTraces(traces, context.runId);
}

// 1. Create a run context with a small fixed budget so the last scripted call overflows it.
// 2. Send each scripted proposal straight to the gateway, in order, printing each normalized result.
// 3. Approve every approval request this run parked, acting as the trusted demo approver.
// 4. Print the run's traces, including the approval decisions linked by parentTraceId.
async function runScriptedDemo(gateway: Gateway, traces: TraceCollector, role: CallerRole) {
  console.log("\n=== Part 2: scripted gateway calls ===");
  const context = createContext("run-scripted", role, SCRIPTED_BUDGET);
  console.log(`runId=${context.runId} role=${role} budget=${SCRIPTED_BUDGET}`);

  for (const call of SCRIPTED_CALLS) {
    const result = await gateway.execute(call, context);
    console.log(`\n> ${call.name} ${JSON.stringify(call.arguments)}`);
    console.log(JSON.stringify(result));
  }

  const pending = gateway.pendingApprovals().filter((approval) => approval.context.runId === context.runId);
  for (const approval of pending) {
    console.log(`\n> approve ${approval.approvalId} (${approval.toolName}) as ${DEMO_APPROVER_ROLE}`);
    console.log(JSON.stringify(await gateway.approve(approval.approvalId, DEMO_APPROVER_ROLE)));
  }
  printTraces(traces, context.runId);
}

// 1. Install the global error handlers.
// 2. Load configuration and register the API key for redaction.
// 3. Read the trusted caller role and build the registry, trace collector, and gateway (with the secret redactor).
// 4. Run the live Gemini demo, then the deterministic scripted demo.
async function main(): Promise<void> {
  installGlobalErrorHandlers();
  const config = loadConfig();
  if (config.geminiApiKey) {
    secretsToRedact.push(config.geminiApiKey);
  }

  const role = parseRole(process.argv.slice(2));
  const traces = new TraceCollector();
  const gateway = new Gateway(createDefaultRegistry(), traces, { redact: redactSecrets });

  await runLiveDemo(config, gateway, traces, role);
  await runScriptedDemo(gateway, traces, role);
}

main().catch((error: unknown) => {
  console.error(`Demo failed: ${safeErrorMessage(error)}`);
  process.exitCode = 1;
});

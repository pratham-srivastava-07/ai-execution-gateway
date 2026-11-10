import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { NotFoundError } from "./errors.js";
import { evaluatePolicy } from "./policy.js";
import type { ToolRegistry } from "./registry.js";
import type { TraceCollector } from "./trace.js";
import type {
  ExecutionContext,
  GatewayError,
  GatewayResult,
  GatewayStatus,
  ToolCall,
  ToolContext,
  ToolDefinition,
} from "./types.js";

type FailureStatus = Exclude<GatewayStatus, "success">;

type Outcome =
  | { status: "success"; data: unknown }
  | { status: FailureStatus; error: GatewayError };

const ERROR_CODES: Record<FailureStatus, string> = {
  unknown_tool: "UNKNOWN_TOOL",
  invalid_arguments: "VALIDATION_ERROR",
  permission_denied: "PERMISSION_DENIED",
  approval_required: "APPROVAL_REQUIRED",
  budget_exceeded: "BUDGET_EXCEEDED",
  timeout: "TIMEOUT",
  execution_error: "EXECUTION_ERROR",
  not_found: "NOT_FOUND",
};

const DEFAULT_MESSAGES: Record<FailureStatus, string> = {
  unknown_tool: "Tool is not registered.",
  invalid_arguments: "Arguments do not match the tool schema.",
  permission_denied: "Caller is not permitted to use this tool.",
  approval_required: "This action requires external approval.",
  budget_exceeded: "Maximum tool-call budget exhausted.",
  timeout: "Tool execution timed out.",
  execution_error: "Tool execution failed.",
  not_found: "Requested item was not found.",
};

/** The trusted execution boundary. Every proposed tool call goes through `execute`. */
export class Gateway {
  // 1. Keep the trusted registry used to resolve tools.
  // 2. Keep the trace collector that receives one record per attempt.
  constructor(
    private readonly registry: ToolRegistry,
    private readonly traces: TraceCollector,
  ) {}

  // 1. Allocate a trace ID and capture the start time.
  // 2. Evaluate the call (budget, registry, policy, validation, handler) and note whether the handler ran.
  // 3. Convert any unexpected internal error into a safe execution_error outcome.
  // 4. Record the trace with outcome, duration, and handler-invocation flag.
  // 5. Return the normalized result envelope.
  async execute(call: ToolCall, context: ExecutionContext): Promise<GatewayResult> {
    const traceId = randomUUID();
    const startedAt = new Date();
    const state = { handlerInvoked: false };

    let outcome: Outcome;
    try {
      outcome = await this.evaluate(call, context, state);
    } catch {
      outcome = failure("execution_error");
    }

    const endedAt = new Date();
    this.traces.record({
      traceId,
      runId: context.runId,
      toolName: call.name,
      callerRole: context.callerRole,
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      durationMs: endedAt.getTime() - startedAt.getTime(),
      status: outcome.status,
      errorCode: outcome.status === "success" ? undefined : outcome.error.code,
      handlerInvoked: state.handlerInvoked,
    });

    return toResult(call.name, traceId, outcome);
  }

  // 1. Consume one attempt from the run budget; reject with budget_exceeded when none remain.
  // 2. Resolve the tool by exact name; reject with unknown_tool on a miss.
  // 3. Apply the permission policy with the trusted caller role; reject on deny or approval-required.
  // 4. Validate the untrusted arguments with the tool's Zod schema; reject with invalid_arguments on failure.
  // 5. Mark the handler as invoked and run it with validated input, bounded by the tool timeout.
  private async evaluate(
    call: ToolCall,
    context: ExecutionContext,
    state: { handlerInvoked: boolean },
  ): Promise<Outcome> {
    if (!context.budget.tryConsume()) {
      return failure("budget_exceeded");
    }

    const tool = this.registry.get(call.name);
    if (!tool) {
      return failure("unknown_tool");
    }

    const decision = evaluatePolicy(tool.permission, context.callerRole);
    if (decision !== "allow") {
      return failure(decision);
    }

    const parsed = tool.inputSchema.safeParse(call.arguments);
    if (!parsed.success) {
      return failure("invalid_arguments", formatValidationError(parsed.error));
    }

    state.handlerInvoked = true;
    const toolContext: ToolContext = Object.freeze({
      runId: context.runId,
      callerRole: context.callerRole,
    });
    return invokeWithTimeout(tool, parsed.data, toolContext);
  }
}

// 1. Start the handler on a microtask so synchronous throws become rejections.
// 2. Map a resolved value to success, a NotFoundError to not_found, and any other error to execution_error.
// 3. Race the handler against a timer that resolves to a timeout outcome.
// 4. Clear the timer whichever side wins and return the winning outcome.
async function invokeWithTimeout(
  tool: ToolDefinition,
  input: unknown,
  context: ToolContext,
): Promise<Outcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const work = Promise.resolve()
    .then(() => tool.handler(input, context))
    .then(
      (data): Outcome => ({ status: "success", data }),
      (error: unknown): Outcome =>
        error instanceof NotFoundError ? failure("not_found", error.message) : failure("execution_error"),
    );

  const timeout = new Promise<Outcome>((resolve) => {
    timer = setTimeout(() => resolve(failure("timeout")), tool.timeoutMs);
  });

  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// 1. Take the first Zod issue.
// 2. Prefix it with the argument path (or "arguments" for the root) so the model knows what to fix.
function formatValidationError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) {
    return DEFAULT_MESSAGES.invalid_arguments;
  }
  const path = issue.path.length > 0 ? issue.path.join(".") : "arguments";
  return `${path}: ${issue.message}`;
}

// 1. Build a failure outcome with the status's error code.
// 2. Use the supplied safe message, or the status's default message.
function failure(status: FailureStatus, message?: string): Outcome {
  return {
    status,
    error: { code: ERROR_CODES[status], message: message ?? DEFAULT_MESSAGES[status] },
  };
}

// 1. Set ok to true only for the success status.
// 2. Attach data on success or error on failure, plus the requested tool name and trace ID.
function toResult(toolName: string, traceId: string, outcome: Outcome): GatewayResult {
  if (outcome.status === "success") {
    return { ok: true, toolName, status: "success", data: outcome.data, traceId };
  }
  return { ok: false, toolName, status: outcome.status, error: outcome.error, traceId };
}

import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { ApprovalQueue, type ApprovalLookup } from "./approvals.js";
import { hashArguments } from "./canonical.js";
import { NotFoundError } from "./errors.js";
import { canApprove, evaluatePolicy } from "./policy.js";
import type { ToolRegistry } from "./registry.js";
import type { TraceCollector } from "./trace.js";
import type {
  CallerRole,
  ExecutionContext,
  GatewayError,
  GatewayResult,
  GatewayStatus,
  PendingApproval,
  ToolCall,
  ToolContext,
  ToolDefinition,
} from "./types.js";

/** Longest tool name or approval ID kept in traces and results. Longer untrusted strings are truncated. */
export const MAX_TRACE_NAME_LENGTH = 64;
const MAX_INTERNAL_ERROR_LENGTH = 500;
const MAX_REJECTION_REASON_LENGTH = 200;
/** Placeholder trace fields for an approve/reject call whose approval ID matches nothing. */
const NO_SUBJECT = "none";

type FailureStatus = Exclude<GatewayStatus, "success">;

type Outcome =
  | { status: "success"; data: unknown }
  | { status: FailureStatus; error: GatewayError; internalError?: string };

/** Mutable trace annotations for one gateway attempt, filled in as the pipeline runs. */
interface Attempt {
  runId: string;
  toolName: string;
  callerRole: CallerRole;
  argsHash: string;
  handlerInvoked: boolean;
  approvalId?: string;
  parentTraceId?: string;
  approverRole?: CallerRole;
  rejectionReason?: string;
}

export interface GatewayOptions {
  /** Queue for approval-required calls. A fresh in-memory queue with the default TTL is used when omitted. */
  approvals?: ApprovalQueue;
  /**
   * Scrubs operator-only error text (internalError) before it is stored in a trace.
   * The gateway cannot know the application's secrets, so pass a redactor that removes them.
   */
  redact?: (text: string) => string;
}

const ERROR_CODES: Record<FailureStatus, string> = {
  unknown_tool: "UNKNOWN_TOOL",
  invalid_arguments: "VALIDATION_ERROR",
  permission_denied: "PERMISSION_DENIED",
  pending_approval: "PENDING_APPROVAL",
  approval_rejected: "APPROVAL_REJECTED",
  approval_expired: "APPROVAL_EXPIRED",
  approval_not_found: "APPROVAL_NOT_FOUND",
  budget_exceeded: "BUDGET_EXCEEDED",
  timeout: "TIMEOUT",
  execution_error: "EXECUTION_ERROR",
  not_found: "NOT_FOUND",
};

const DEFAULT_MESSAGES: Record<FailureStatus, string> = {
  unknown_tool: "Tool is not registered.",
  invalid_arguments: "Arguments do not match the tool schema.",
  permission_denied: "Caller is not permitted to use this tool.",
  pending_approval: "Submitted for approval. The action has not been executed.",
  approval_rejected: "The approval request was rejected. The action was not executed.",
  approval_expired: "The approval request expired. The action was not executed.",
  approval_not_found: "No pending approval request matches that ID.",
  budget_exceeded: "Maximum tool-call budget exhausted.",
  timeout: "Tool execution timed out.",
  execution_error: "Tool execution failed.",
  not_found: "Requested item was not found.",
};

/** The trusted execution boundary. Every proposed tool call goes through `execute`. */
export class Gateway {
  private readonly approvals: ApprovalQueue;
  private readonly redact: (text: string) => string;

  // 1. Keep the trusted registry used to resolve tools.
  // 2. Keep the trace collector that receives one record per attempt.
  // 3. Use the supplied approval queue and redactor, or a default queue and a pass-through redactor.
  constructor(
    private readonly registry: ToolRegistry,
    private readonly traces: TraceCollector,
    options: GatewayOptions = {},
  ) {
    this.approvals = options.approvals ?? new ApprovalQueue();
    this.redact = options.redact ?? ((text) => text);
  }

  // 1. Hash the raw proposed arguments for the audit trail.
  // 2. Run the pipeline (budget, registry, policy, validation, approval parking or handler) inside a tracked attempt.
  // 3. Return the normalized result envelope.
  async execute(call: ToolCall, context: ExecutionContext): Promise<GatewayResult> {
    const attempt: Attempt = {
      runId: context.runId,
      toolName: call.name,
      callerRole: context.callerRole,
      argsHash: hashArguments(call.arguments),
      handlerInvoked: false,
    };
    return this.track(attempt, (traceId) => this.evaluate(call, context, traceId, attempt));
  }

  // 1. Look up the approval and describe it in the trace (or use placeholders when the ID matches nothing).
  // 2. Reject unknown, already-decided, or expired approvals, and approvers whose role may not decide.
  // 3. Consume the approval so it can never run twice.
  // 4. Re-resolve the tool, re-check policy for the original requester, and re-validate the stored arguments.
  // 5. Run the handler with a timeout and record a trace linked to the parking trace via parentTraceId.
  async approve(approvalId: string, approverRole: CallerRole): Promise<GatewayResult> {
    const lookup = this.approvals.lookup(approvalId);
    const attempt = decisionAttempt(lookup, approvalId, approverRole);
    return this.track(attempt, async () => {
      const blocked = checkDecision(lookup, approverRole);
      if (blocked || lookup.state !== "pending") {
        return blocked ?? failure("approval_not_found");
      }
      if (!this.approvals.consume(approvalId)) {
        return failure("approval_not_found");
      }
      return this.runApproved(lookup.approval, attempt);
    });
  }

  // 1. Look up the approval and describe it in the trace (or use placeholders when the ID matches nothing).
  // 2. Reject unknown, already-decided, or expired approvals, and approvers whose role may not decide.
  // 3. Consume the approval so it can never be decided again, and record the truncated reason.
  // 4. Return approval_rejected; the handler never runs.
  async reject(approvalId: string, approverRole: CallerRole, reason: string): Promise<GatewayResult> {
    const lookup = this.approvals.lookup(approvalId);
    const attempt = decisionAttempt(lookup, approvalId, approverRole);
    return this.track(attempt, async () => {
      const blocked = checkDecision(lookup, approverRole);
      if (blocked || lookup.state !== "pending") {
        return blocked ?? failure("approval_not_found");
      }
      if (!this.approvals.consume(approvalId)) {
        return failure("approval_not_found");
      }
      attempt.rejectionReason = sanitizeText(reason, MAX_REJECTION_REASON_LENGTH);
      return failure("approval_rejected");
    });
  }

  // 1. Return the approval requests still waiting for a decision (expired ones are dropped).
  pendingApprovals(): PendingApproval[] {
    return this.approvals.list();
  }

  // 1. Allocate a trace ID and capture the start time.
  // 2. Run the attempt body; convert any unexpected internal error into a safe execution_error outcome.
  // 3. Record the trace with sanitized names, redacted internal error, duration, and handler flag.
  // 4. Return the normalized result envelope.
  private async track(attempt: Attempt, body: (traceId: string) => Promise<Outcome>): Promise<GatewayResult> {
    const traceId = randomUUID();
    const startedAt = new Date();

    let outcome: Outcome;
    try {
      outcome = await body(traceId);
    } catch (error) {
      outcome = failure("execution_error", undefined, describeError(error));
    }

    const endedAt = new Date();
    const toolName = sanitizeText(attempt.toolName, MAX_TRACE_NAME_LENGTH);
    const approvalId =
      attempt.approvalId === undefined ? undefined : sanitizeText(attempt.approvalId, MAX_TRACE_NAME_LENGTH);
    this.traces.record({
      traceId,
      runId: attempt.runId,
      toolName,
      callerRole: attempt.callerRole,
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      durationMs: endedAt.getTime() - startedAt.getTime(),
      status: outcome.status,
      errorCode: outcome.status === "success" ? undefined : outcome.error.code,
      handlerInvoked: attempt.handlerInvoked,
      argsHash: attempt.argsHash,
      internalError:
        outcome.status !== "success" && outcome.internalError !== undefined
          ? this.redactInternal(outcome.internalError)
          : undefined,
      approvalId,
      parentTraceId: attempt.parentTraceId,
      approverRole: attempt.approverRole,
      rejectionReason: attempt.rejectionReason,
    });

    return toResult(toolName, traceId, outcome, approvalId);
  }

  // 1. Consume one attempt from the run budget; reject with budget_exceeded when none remain.
  // 2. Resolve the tool by exact name; reject with unknown_tool on a miss.
  // 3. Apply the permission policy with the trusted caller role; reject with permission_denied on deny.
  // 4. Validate the untrusted arguments with the tool's Zod schema; reject with invalid_arguments on failure.
  // 5. For approval-required tools, park the validated call and return pending_approval without running it.
  // 6. Otherwise mark the handler as invoked and run it with validated input, bounded by the tool timeout.
  private async evaluate(
    call: ToolCall,
    context: ExecutionContext,
    traceId: string,
    attempt: Attempt,
  ): Promise<Outcome> {
    if (!context.budget.tryConsume()) {
      return failure("budget_exceeded");
    }

    const tool = this.registry.get(call.name);
    if (!tool) {
      return failure("unknown_tool");
    }

    const decision = evaluatePolicy(tool.permission, context.callerRole);
    if (decision === "permission_denied") {
      return failure("permission_denied");
    }

    const parsed = tool.inputSchema.safeParse(call.arguments);
    if (!parsed.success) {
      return failure("invalid_arguments", formatValidationError(parsed.error));
    }

    if (decision === "approval_required") {
      const approval = this.approvals.park({
        traceId,
        toolName: tool.name,
        arguments: call.arguments,
        argsHash: attempt.argsHash,
        context: { runId: context.runId, callerRole: context.callerRole },
      });
      attempt.approvalId = approval.approvalId;
      return failure("pending_approval");
    }

    attempt.handlerInvoked = true;
    return invokeWithTimeout(tool, parsed.data, { runId: context.runId, callerRole: context.callerRole });
  }

  // 1. Re-resolve the tool by name; it may have been removed since the request was parked.
  // 2. Re-check policy for the original requester; a tool that now denies them stays denied.
  // 3. Re-validate the stored arguments against the current schema.
  // 4. Mark the handler as invoked and run it with the requester's context, bounded by the tool timeout.
  private async runApproved(approval: PendingApproval, attempt: Attempt): Promise<Outcome> {
    const tool = this.registry.get(approval.toolName);
    if (!tool) {
      return failure("unknown_tool");
    }
    if (evaluatePolicy(tool.permission, approval.context.callerRole) === "permission_denied") {
      return failure("permission_denied");
    }
    const parsed = tool.inputSchema.safeParse(approval.arguments);
    if (!parsed.success) {
      return failure("invalid_arguments", formatValidationError(parsed.error));
    }
    attempt.handlerInvoked = true;
    return invokeWithTimeout(tool, parsed.data, approval.context);
  }

  // 1. Pass the text through the application's redactor; if the redactor throws, drop the text entirely.
  // 2. Sanitize control characters and cap the length.
  private redactInternal(text: string): string {
    let redacted: string;
    try {
      redacted = this.redact(text);
    } catch {
      redacted = "[redaction failed]";
    }
    return sanitizeText(redacted, MAX_INTERNAL_ERROR_LENGTH);
  }
}

// 1. For a known approval, describe the trace with the requester's run, role, tool, and argument hash.
// 2. For an unknown ID, use placeholder subject fields and the approver's role.
// 3. Record the approval ID, approver role, and (when known) the parking trace as parent.
function decisionAttempt(lookup: ApprovalLookup, approvalId: string, approverRole: CallerRole): Attempt {
  const approval = lookup.state === "not_found" ? undefined : lookup.approval;
  return {
    runId: approval?.context.runId ?? NO_SUBJECT,
    toolName: approval?.toolName ?? NO_SUBJECT,
    callerRole: approval?.context.callerRole ?? approverRole,
    argsHash: approval?.argsHash ?? NO_SUBJECT,
    handlerInvoked: false,
    approvalId,
    parentTraceId: approval?.traceId,
    approverRole,
  };
}

// 1. Return approval_not_found when the ID matches no pending approval (unknown or already decided).
// 2. Return approval_expired when the approval outlived its TTL.
// 3. Return permission_denied when the approver's role may not decide approvals.
// 4. Return undefined when the decision may proceed.
function checkDecision(lookup: ApprovalLookup, approverRole: CallerRole): Outcome | undefined {
  if (lookup.state === "not_found") {
    return failure("approval_not_found");
  }
  if (lookup.state === "expired") {
    return failure("approval_expired");
  }
  if (!canApprove(approverRole)) {
    return failure("permission_denied", "Caller is not permitted to decide approvals.");
  }
  return undefined;
}

// 1. Create an abort controller and give the handler a frozen context carrying its signal.
// 2. Start the handler on a microtask so synchronous throws become rejections.
// 3. Map a resolved value to success, a NotFoundError to not_found, and any other error to execution_error.
// 4. Race the handler against a timer that resolves to a timeout outcome and then aborts the signal.
// 5. Clear the timer whichever side wins and return the winning outcome.
async function invokeWithTimeout(
  tool: ToolDefinition,
  input: unknown,
  base: { runId: string; callerRole: CallerRole },
): Promise<Outcome> {
  const controller = new AbortController();
  const context: ToolContext = Object.freeze({
    runId: base.runId,
    callerRole: base.callerRole,
    signal: controller.signal,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;

  const work = Promise.resolve()
    .then(() => tool.handler(input, context))
    .then(
      (data): Outcome => ({ status: "success", data }),
      (error: unknown): Outcome =>
        error instanceof NotFoundError
          ? failure("not_found", error.message)
          : failure("execution_error", undefined, describeError(error)),
    );

  const timeout = new Promise<Outcome>((resolve) => {
    timer = setTimeout(() => {
      resolve(failure("timeout"));
      controller.abort();
    }, tool.timeoutMs);
  });

  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// 1. Describe an Error as "name: message".
// 2. Describe any other thrown value only by its type, never by its content.
function describeError(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return `Non-Error value thrown (${typeof error})`;
}

// 1. Replace non-string input with a placeholder (the value is untrusted).
// 2. Replace control characters with "?" so trace lines cannot be split or spoofed.
// 3. Truncate to the maximum length, marking the cut with "...".
export function sanitizeText(value: unknown, maxLength: number): string {
  const text = typeof value === "string" ? value : "<non-string>";
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
  return clean.length <= maxLength ? clean : `${clean.slice(0, maxLength - 3)}...`;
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
// 3. Attach the operator-only internal error text when given.
function failure(status: FailureStatus, message?: string, internalError?: string): Outcome {
  return {
    status,
    error: { code: ERROR_CODES[status], message: message ?? DEFAULT_MESSAGES[status] },
    internalError,
  };
}

// 1. Set ok to true only for the success status.
// 2. Attach data on success or the safe error on failure (never the internal error).
// 3. Add the sanitized tool name, trace ID, and approval ID when there is one.
function toResult(toolName: string, traceId: string, outcome: Outcome, approvalId?: string): GatewayResult {
  const extra = approvalId === undefined ? {} : { approvalId };
  if (outcome.status === "success") {
    return { ok: true, toolName, status: "success", data: outcome.data, traceId, ...extra };
  }
  return { ok: false, toolName, status: outcome.status, error: outcome.error, traceId, ...extra };
}

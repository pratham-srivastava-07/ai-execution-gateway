import type { z } from "zod";
import type { RunBudget } from "./budget.js";

export type CallerRole = "user" | "admin";

export type ToolPermission = "read" | "write" | "approval_required";

export type GatewayStatus =
  | "success"
  | "unknown_tool"
  | "invalid_arguments"
  | "permission_denied"
  | "pending_approval"
  | "approval_rejected"
  | "approval_expired"
  | "approval_not_found"
  | "budget_exceeded"
  | "timeout"
  | "execution_error"
  | "not_found";

/** Trusted, read-only metadata a handler may use. Never contains the budget or provider client. */
export interface ToolContext {
  readonly runId: string;
  readonly callerRole: CallerRole;
  /** Aborted when the gateway gives up on the handler (timeout). Handlers should stop work when it fires. */
  readonly signal: AbortSignal;
}

/** Trusted runtime metadata supplied by the application for one agent run. */
export interface ExecutionContext {
  readonly runId: string;
  readonly callerRole: CallerRole;
  readonly budget: RunBudget;
}

export interface ToolDefinition<TSchema extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  inputSchema: TSchema;
  permission: ToolPermission;
  timeoutMs: number;
  // Method syntax keeps specific tool definitions assignable to the generic registry type.
  handler(input: z.infer<TSchema>, context: ToolContext): Promise<unknown> | unknown;
}

/** Untrusted, model-proposed invocation. */
export interface ToolCall {
  name: string;
  arguments: unknown;
}

export interface GatewayError {
  code: string;
  message: string;
}

export interface GatewayResult {
  ok: boolean;
  toolName: string;
  status: GatewayStatus;
  data?: unknown;
  error?: GatewayError;
  traceId: string;
  /** Set for pending_approval and for approve/reject decisions. Application-side only; never sent to the model. */
  approvalId?: string;
}

/** A validated approval-required call parked until an approver decides. */
export interface PendingApproval {
  readonly approvalId: string;
  /** Trace ID of the attempt that parked this call. Decision traces link to it via parentTraceId. */
  readonly traceId: string;
  readonly toolName: string;
  /** Deep copy of the raw proposed arguments. Re-validated before the handler runs. */
  readonly arguments: unknown;
  readonly argsHash: string;
  /** Snapshot of the requester's trusted context at the time of the request. */
  readonly context: { readonly runId: string; readonly callerRole: CallerRole };
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface TraceRecord {
  traceId: string;
  runId: string;
  /** Requested tool name, sanitized and truncated (it is an untrusted model string). */
  toolName: string;
  callerRole: CallerRole;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  status: GatewayStatus;
  errorCode?: string;
  handlerInvoked: boolean;
  /** SHA-256 of the canonical JSON of the raw proposed arguments, or "unhashable". */
  argsHash: string;
  /** Operator-only, redacted cause of an execution_error. Never sent to the model. */
  internalError?: string;
  approvalId?: string;
  /** For approve/reject traces: the trace that parked the request. */
  parentTraceId?: string;
  /** For approve/reject traces: the trusted role of the approver. */
  approverRole?: CallerRole;
  /** For reject traces: the approver's stated reason, truncated. */
  rejectionReason?: string;
}

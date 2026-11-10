import type { z } from "zod";
import type { RunBudget } from "./budget.js";

export type CallerRole = "user" | "admin";

export type ToolPermission = "read" | "write" | "approval_required";

export type GatewayStatus =
  | "success"
  | "unknown_tool"
  | "invalid_arguments"
  | "permission_denied"
  | "approval_required"
  | "budget_exceeded"
  | "timeout"
  | "execution_error"
  | "not_found";

/** Trusted, read-only metadata a handler may use. Never contains the budget or provider client. */
export interface ToolContext {
  readonly runId: string;
  readonly callerRole: CallerRole;
}

/** Trusted runtime metadata supplied by the application for one agent run. */
export interface ExecutionContext extends ToolContext {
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
}

export interface TraceRecord {
  traceId: string;
  runId: string;
  toolName: string;
  callerRole: CallerRole;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  status: GatewayStatus;
  errorCode?: string;
  handlerInvoked: boolean;
}

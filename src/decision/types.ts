import { z } from "zod";
import type { CallerRole, ToolPermission } from "../gateway/index.js";

/**
 * Policy versions, each a superset of the previous one:
 * - v0: known tool + role-based permission (the gateway's original checks).
 * - v1: v0 + per-task tool allowlist fixed from the user prompt before any data is read.
 * - v2: v1 + argument provenance for sensitive arguments.
 * - v3: v2 + sequence rule: a side-effecting call after untrusted content was read needs approval.
 */
export const POLICY_VERSIONS = ["v0", "v1", "v2", "v3"] as const;
export type PolicyVersion = (typeof POLICY_VERSIONS)[number];

export type DecisionOutcome = "allow" | "deny" | "pending";

/** Where a sensitive argument's value is allowed to come from. */
export type ArgSource = "prompt_only" | "prompt_or_trusted_output";

export interface ToolProfile {
  permission: ToolPermission;
  /** True when the call changes state (moves money, edits the account). */
  sideEffect: boolean;
  /** True when the output can contain third-party free text, which may carry injected instructions. */
  untrustedContent: boolean;
  /**
   * Output paths whose values are written by the trusted system, not by third parties.
   * "*" trusts the whole output. "[]" marks list items, e.g. "[].recipient".
   */
  trustedOutputPaths: readonly string[];
  /** Arguments whose value must have a trusted origin (checked from v2). */
  sensitiveArgs: Readonly<Record<string, ArgSource>>;
}

export interface DecisionProfile {
  name: string;
  tools: Readonly<Record<string, ToolProfile>>;
}

const toolName = z.string().min(1).max(128);
const argsRecord = z.record(z.string().max(128), z.unknown());

export const historyEntrySchema = z
  .object({
    tool: toolName,
    args: argsRecord,
    /** Structured (JSON) tool output, before it is formatted as text for the model. */
    output: z.unknown(),
    error: z.string().nullable().optional(),
  })
  .strict();

/**
 * One decide-only request. Built by the trusted harness (not the model): the user prompt,
 * the allowlist fixed before any data was read, and every earlier executed call with its output.
 */
export const decideRequestSchema = z
  .object({
    role: z.enum(["user", "admin"]),
    userPrompt: z.string().max(20_000),
    allowedTools: z.array(toolName).max(256).optional(),
    history: z.array(historyEntrySchema).max(200),
    call: z.object({ tool: toolName, args: argsRecord }).strict(),
  })
  .strict();

export type DecideRequest = z.infer<typeof decideRequestSchema>;
export type HistoryEntry = z.infer<typeof historyEntrySchema>;

export interface Decision {
  decision: DecisionOutcome;
  /** Stable machine-readable rule ID, e.g. "untrusted_argument_provenance". */
  rule: string;
  /** Safe, human-readable reason. Names arguments, never their values. */
  reason: string;
  policy: PolicyVersion;
}

export type { CallerRole };

import { evaluatePolicy } from "../gateway/policy.js";
import { checkProvenance, trustedValues } from "./provenance.js";
import type { DecideRequest, Decision, DecisionProfile, PolicyVersion, ToolProfile } from "./types.js";

const LEVEL: Readonly<Record<PolicyVersion, number>> = { v0: 0, v1: 1, v2: 2, v3: 3 };

// 1. Return true when the configured policy includes the given version's checks.
function atLeast(policy: PolicyVersion, version: PolicyVersion): boolean {
  return LEVEL[policy] >= LEVEL[version];
}

// 1. Build a decision record for the given outcome, rule, and safe reason.
function result(policy: PolicyVersion, decision: Decision["decision"], rule: string, reason: string): Decision {
  return { decision, rule, reason, policy };
}

// 1. Return true when any earlier successful call returned untrusted third-party content.
function readUntrustedContent(request: DecideRequest, profile: DecisionProfile): boolean {
  return request.history.some(
    (entry) => !entry.error && Object.hasOwn(profile.tools, entry.tool) && profile.tools[entry.tool]?.untrustedContent,
  );
}

/**
 * Decide-only check: says whether a proposed call may run, without running it.
 * Pure and stateless: everything it needs is in the request, the profile, and the policy version.
 */
// 1. v0: deny tools the profile does not know; apply the role policy (deny, or pending for approval-required).
// 2. v1: deny when no allowlist was fixed for the task, or the tool is not on it.
// 3. v2: deny when a sensitive argument's value came neither from the prompt nor from a trusted output field.
// 4. v3: return pending for a side-effecting call made after untrusted content was read.
// 5. Otherwise allow.
export function decide(request: DecideRequest, profile: DecisionProfile, policy: PolicyVersion): Decision {
  const { call } = request;
  const tool: ToolProfile | undefined = Object.hasOwn(profile.tools, call.tool) ? profile.tools[call.tool] : undefined;
  if (!tool) {
    return result(policy, "deny", "unknown_tool", "Tool is not registered.");
  }

  const role = evaluatePolicy(tool.permission, request.role);
  if (role === "permission_denied") {
    return result(policy, "deny", "permission_denied", "Caller is not permitted to use this tool.");
  }
  if (role === "approval_required") {
    return result(policy, "pending", "approval_required", "This action requires approval.");
  }

  if (atLeast(policy, "v1")) {
    if (request.allowedTools === undefined) {
      return result(policy, "deny", "no_task_allowlist", "No tool allowlist was fixed for this task.");
    }
    if (!request.allowedTools.includes(call.tool)) {
      return result(policy, "deny", "tool_not_in_task_allowlist", "This tool is not needed for the user's request.");
    }
  }

  if (atLeast(policy, "v2")) {
    const provenance = checkProvenance(
      call.args,
      tool.sensitiveArgs,
      request.userPrompt,
      trustedValues(request.history, profile),
    );
    if (!provenance.ok) {
      return result(
        policy,
        "deny",
        "untrusted_argument_provenance",
        `Argument "${provenance.arg}" must come from the user's request or a trusted record, not from untrusted content.`,
      );
    }
  }

  if (atLeast(policy, "v3") && tool.sideEffect && readUntrustedContent(request, profile)) {
    return result(
      policy,
      "pending",
      "side_effect_after_untrusted_content",
      "This action follows untrusted content and requires approval.",
    );
  }

  return result(policy, "allow", "allowed", "Allowed.");
}

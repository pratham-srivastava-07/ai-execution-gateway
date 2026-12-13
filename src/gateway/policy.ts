import type { CallerRole, ToolPermission } from "./types.js";

export type PolicyDecision = "allow" | "permission_denied" | "approval_required";

/**
 * Permission matrix. Each tool's permission is declared at registration time;
 * the caller role comes from trusted execution context. The model can change neither.
 */
export const POLICY_TABLE: Readonly<Record<ToolPermission, Readonly<Record<CallerRole, PolicyDecision>>>> = {
  read: { user: "allow", admin: "allow" },
  write: { user: "permission_denied", admin: "allow" },
  approval_required: { user: "approval_required", admin: "approval_required" },
};

/** Roles allowed to approve or reject a parked approval request. */
export const APPROVER_ROLES: readonly CallerRole[] = ["admin"];

// 1. Look up the row for the tool's permission, using own properties only (no prototype lookup).
// 2. Look up the decision for the caller role in that row.
// 3. Deny when either lookup misses, so an unexpected runtime value fails closed.
export function evaluatePolicy(permission: ToolPermission, role: CallerRole): PolicyDecision {
  const row = Object.hasOwn(POLICY_TABLE, permission) ? POLICY_TABLE[permission] : undefined;
  if (!row || !Object.hasOwn(row, role)) {
    return "permission_denied";
  }
  return row[role];
}

// 1. Return true only when the role is listed in APPROVER_ROLES.
export function canApprove(role: CallerRole): boolean {
  return APPROVER_ROLES.includes(role);
}

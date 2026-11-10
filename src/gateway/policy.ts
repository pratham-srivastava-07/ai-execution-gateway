import type { CallerRole, ToolPermission } from "./types.js";

export type PolicyDecision = "allow" | "permission_denied" | "approval_required";

// 1. Block approval-required tools for every role, admin included; no approval workflow exists.
// 2. Allow read tools for both user and admin.
// 3. Allow write tools only for admin; deny everyone else.
export function evaluatePolicy(permission: ToolPermission, role: CallerRole): PolicyDecision {
  if (permission === "approval_required") {
    return "approval_required";
  }
  if (permission === "read") {
    return "allow";
  }
  return role === "admin" ? "allow" : "permission_denied";
}

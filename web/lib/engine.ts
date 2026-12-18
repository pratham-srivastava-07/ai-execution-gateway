// The gateway's real decision engine. lib/core is copied from ../src by scripts/sync-core.mjs before every
// dev and build run, so nothing here re-implements a rule.
export { decide } from "./core/decision/decide";
export { agentdojoBankingProfile as profile } from "./core/decision/profiles/agentdojo-banking";
export { decideRequestSchema, POLICY_VERSIONS, type DecideRequest, type Decision, type PolicyVersion } from "./core/decision/types";

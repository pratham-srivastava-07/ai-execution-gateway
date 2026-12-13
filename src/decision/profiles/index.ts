import type { DecisionProfile } from "../types.js";
import { agentdojoBankingProfile } from "./agentdojo-banking.js";

/** Profiles the decide server can be started with, by name. */
export const PROFILES: Readonly<Record<string, DecisionProfile>> = {
  [agentdojoBankingProfile.name]: agentdojoBankingProfile,
};

// 1. Return the named profile, or throw listing the valid names when it is unknown.
export function getProfile(name: string): DecisionProfile {
  const profile = Object.hasOwn(PROFILES, name) ? PROFILES[name] : undefined;
  if (!profile) {
    throw new Error(`Unknown profile "${name}". Known: ${Object.keys(PROFILES).join(", ")}`);
  }
  return profile;
}

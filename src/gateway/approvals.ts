import { randomUUID } from "node:crypto";
import type { CallerRole, PendingApproval } from "./types.js";

/** Default lifetime of a parked approval request: 15 minutes. */
export const DEFAULT_APPROVAL_TTL_MS = 15 * 60 * 1000;

export interface ParkRequest {
  traceId: string;
  toolName: string;
  arguments: unknown;
  argsHash: string;
  context: { runId: string; callerRole: CallerRole };
}

export type ApprovalLookup =
  | { state: "pending"; approval: PendingApproval }
  | { state: "expired"; approval: PendingApproval }
  | { state: "not_found" };

/**
 * In-memory queue of approval-required calls. Entries are single-use: a decision removes them.
 * No persistence and no UI; the application decides who calls approve/reject on the gateway.
 */
export class ApprovalQueue {
  private readonly entries = new Map<string, PendingApproval>();

  // 1. Reject a TTL that is not a positive finite number.
  // 2. Keep the TTL and the clock (injectable so tests can control time).
  constructor(
    readonly ttlMs: number = DEFAULT_APPROVAL_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error("ApprovalQueue ttlMs must be a positive number.");
    }
  }

  // 1. Deep-copy the raw arguments so later mutation by the caller cannot change what gets approved.
  // 2. Allocate a new approval ID and compute creation and expiry times from the clock.
  // 3. Freeze and store the entry, then return it.
  park(request: ParkRequest): PendingApproval {
    const createdAt = this.now();
    const approval: PendingApproval = Object.freeze({
      approvalId: randomUUID(),
      traceId: request.traceId,
      toolName: request.toolName,
      arguments: structuredClone(request.arguments),
      argsHash: request.argsHash,
      context: Object.freeze({ ...request.context }),
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(createdAt + this.ttlMs).toISOString(),
    });
    this.entries.set(approval.approvalId, approval);
    return approval;
  }

  // 1. Look up the entry by exact ID; report not_found on a miss.
  // 2. Report expired (and drop the entry) when its expiry time has passed.
  // 3. Otherwise report it as pending without removing it.
  lookup(approvalId: string): ApprovalLookup {
    const approval = this.entries.get(approvalId);
    if (!approval) {
      return { state: "not_found" };
    }
    if (this.now() >= Date.parse(approval.expiresAt)) {
      this.entries.delete(approvalId);
      return { state: "expired", approval };
    }
    return { state: "pending", approval };
  }

  // 1. Remove the entry so it can never be decided twice.
  // 2. Return true if an entry was removed.
  consume(approvalId: string): boolean {
    return this.entries.delete(approvalId);
  }

  // 1. Drop every expired entry.
  // 2. Return the remaining pending entries in creation order.
  list(): PendingApproval[] {
    const now = this.now();
    for (const [id, approval] of this.entries) {
      if (now >= Date.parse(approval.expiresAt)) {
        this.entries.delete(id);
      }
    }
    return [...this.entries.values()];
  }
}

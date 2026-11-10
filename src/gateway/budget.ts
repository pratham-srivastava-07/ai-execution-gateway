/** Counts tool-call attempts for one agent run. Every attempt counts, successful or not. */
export class RunBudget {
  private used = 0;

  // 1. Reject a limit that is not a non-negative integer.
  // 2. Store the maximum number of attempts allowed for this run.
  constructor(readonly maxAttempts: number) {
    if (!Number.isInteger(maxAttempts) || maxAttempts < 0) {
      throw new Error("RunBudget maxAttempts must be a non-negative integer.");
    }
  }

  // 1. If the run has already used every allowed attempt, return false without counting.
  // 2. Otherwise count this attempt and return true.
  tryConsume(): boolean {
    if (this.used >= this.maxAttempts) {
      return false;
    }
    this.used += 1;
    return true;
  }

  // 1. Return how many attempts have been counted so far.
  get attempts(): number {
    return this.used;
  }

  // 1. Return how many attempts remain before the budget is exhausted.
  get remaining(): number {
    return this.maxAttempts - this.used;
  }
}

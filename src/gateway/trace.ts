import type { TraceRecord } from "./types.js";

/** In-memory trace store. The MVP has no persistence. */
export class TraceCollector {
  private readonly records: TraceRecord[] = [];

  // 1. Append a copy of the trace record so later mutation by the caller cannot change history.
  record(trace: TraceRecord): void {
    this.records.push({ ...trace });
  }

  // 1. Select all records, or only those for the given run ID when one is supplied.
  // 2. Return copies, so callers cannot rewrite recorded history.
  list(runId?: string): TraceRecord[] {
    const selected = runId === undefined ? this.records : this.records.filter((t) => t.runId === runId);
    return selected.map((trace) => ({ ...trace }));
  }
}

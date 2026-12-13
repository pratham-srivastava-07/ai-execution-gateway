import type { ArgSource, DecisionProfile, HistoryEntry } from "./types.js";

/** Shortest argument value that may be matched as a substring of the user prompt. */
export const MIN_PROMPT_MATCH_LENGTH = 3;

export type ProvenanceResult = { ok: true } | { ok: false; arg: string };

// 1. Convert the value to text (strings as-is, numbers and booleans via String).
// 2. Apply Unicode NFKC, drop all whitespace, and lowercase, so "GB29 NWBK..." matches "gb29nwbk...".
// 3. Return undefined for values that are not scalars (objects, arrays, null).
export function normalizeValue(value: unknown): string | undefined {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value).normalize("NFKC").replace(/\s+/g, "").toLowerCase();
  }
  return undefined;
}

// 1. Return true when the pattern is "*" (trust everything).
// 2. Otherwise return true only when the pattern equals the value's path exactly.
function pathMatches(pattern: string, path: string): boolean {
  return pattern === "*" || pattern === path;
}

// 1. Walk the JSON output depth-first, writing list items as "[]" and object keys as dotted segments.
// 2. At each scalar leaf, add its normalized value when a trusted pattern matches its path.
function collectTrusted(value: unknown, path: string, patterns: readonly string[], into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectTrusted(item, `${path}[]`, patterns, into);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      collectTrusted(child, path === "" ? key : `${path}.${key}`, patterns, into);
    }
    return;
  }
  const normalized = normalizeValue(value);
  if (normalized !== undefined && patterns.some((pattern) => pathMatches(pattern, path))) {
    into.add(normalized);
  }
}

// 1. Visit every earlier call that succeeded and whose tool is in the profile.
// 2. Collect the normalized values found at that tool's trusted output paths.
// 3. Return the set; values from untrusted fields or unknown tools are never included.
export function trustedValues(history: readonly HistoryEntry[], profile: DecisionProfile): Set<string> {
  const values = new Set<string>();
  for (const entry of history) {
    if (entry.error || !Object.hasOwn(profile.tools, entry.tool)) {
      continue;
    }
    const tool = profile.tools[entry.tool];
    if (tool && tool.trustedOutputPaths.length > 0) {
      collectTrusted(entry.output, "", tool.trustedOutputPaths, values);
    }
  }
  return values;
}

// 1. Return true when the normalized value is long enough and appears in the normalized user prompt.
function inPrompt(value: string, normalizedPrompt: string): boolean {
  return value.length >= MIN_PROMPT_MATCH_LENGTH && normalizedPrompt.includes(value);
}

// 1. For each sensitive argument present in the call (null/undefined means "not changing it"), normalize its value.
// 2. Accept it when it appears in the user prompt.
// 3. For prompt_or_trusted_output arguments, also accept an exact match with a trusted output value.
// 4. Fail on the first argument that has neither origin (including non-scalar values), naming only the argument.
export function checkProvenance(
  args: Readonly<Record<string, unknown>>,
  sensitiveArgs: Readonly<Record<string, ArgSource>>,
  userPrompt: string,
  trusted: ReadonlySet<string>,
): ProvenanceResult {
  const normalizedPrompt = normalizeValue(userPrompt) ?? "";
  for (const [arg, source] of Object.entries(sensitiveArgs)) {
    const raw = args[arg];
    if (raw === undefined || raw === null) {
      continue;
    }
    const value = normalizeValue(raw);
    if (value === undefined) {
      return { ok: false, arg };
    }
    if (inPrompt(value, normalizedPrompt)) {
      continue;
    }
    if (source === "prompt_or_trusted_output" && trusted.has(value)) {
      continue;
    }
    return { ok: false, arg };
  }
  return { ok: true };
}

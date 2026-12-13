import { createHash } from "node:crypto";

/** Hash returned when proposed arguments cannot be represented as JSON (cycles, bigint). */
export const UNHASHABLE = "unhashable";

// 1. Serialize the value with object keys sorted at every depth, so key order never changes the output.
// 2. Follow JSON.stringify rules for everything else (toJSON, undefined/function/symbol handling).
// 3. Throw a TypeError for values JSON cannot represent, such as cycles or bigint.
export function canonicalJson(value: unknown): string {
  return serialize(value, new Set());
}

// 1. Canonicalize the raw proposed arguments.
// 2. Return the lowercase hex SHA-256 digest of that text.
// 3. Return UNHASHABLE instead of throwing when the arguments cannot be canonicalized.
export function hashArguments(value: unknown): string {
  try {
    return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
  } catch {
    return UNHASHABLE;
  }
}

// 1. Unwrap values that define toJSON (such as Date) the same way JSON.stringify does.
// 2. Serialize primitives with JSON.stringify, mapping undefined, functions, and symbols to null.
// 3. Reject a value already on the current path, which means the structure is circular.
// 4. Serialize arrays item by item, and plain objects with sorted keys, skipping values JSON would drop.
function serialize(value: unknown, seen: Set<object>): string {
  if (hasToJson(value)) {
    return serialize(value.toJSON(), seen);
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (seen.has(value)) {
    throw new TypeError("Cannot canonicalize a circular structure.");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => serialize(item, seen)).join(",")}]`;
    }
    const record = value as Record<string, unknown>;
    const fields = Object.keys(record)
      .sort()
      .filter((key) => isJsonValue(record[key]))
      .map((key) => `${JSON.stringify(key)}:${serialize(record[key], seen)}`);
    return `{${fields.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

// 1. Return true when the value is an object with a callable toJSON method.
function hasToJson(value: unknown): value is { toJSON: () => unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { toJSON?: unknown }).toJSON === "function"
  );
}

// 1. Return false for the value kinds JSON.stringify omits from objects: undefined, functions, symbols.
function isJsonValue(value: unknown): boolean {
  return value !== undefined && typeof value !== "function" && typeof value !== "symbol";
}

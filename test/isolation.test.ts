import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const GATEWAY_DIR = join(import.meta.dirname, "..", "src", "gateway");
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g;

// 1. Read every TypeScript file in src/gateway.
// 2. Collect each module specifier it imports, re-exports, or requires.
function gatewayImports(): Array<{ file: string; specifier: string }> {
  return readdirSync(GATEWAY_DIR)
    .filter((file) => file.endsWith(".ts"))
    .flatMap((file) => {
      const source = readFileSync(join(GATEWAY_DIR, file), "utf8");
      return [...source.matchAll(SPECIFIER)].map((match) => ({ file, specifier: match[1] ?? "" }));
    });
}

// 1. Allow sibling gateway modules, Node built-ins, and zod. Everything else is a dependency leak.
function isAllowed(specifier: string): boolean {
  return /^\.\/[\w-]+\.js$/.test(specifier) || specifier.startsWith("node:") || specifier === "zod";
}

describe("gateway isolation", () => {
  it("src/gateway imports no provider SDK, agent code, or other application layer", () => {
    const imports = gatewayImports();
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter(({ specifier }) => !isAllowed(specifier))).toEqual([]);
  });
});

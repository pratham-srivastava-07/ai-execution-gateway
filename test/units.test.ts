import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canApprove,
  canonicalJson,
  evaluatePolicy,
  hashArguments,
  RunBudget,
  ToolRegistry,
  UNHASHABLE,
  type CallerRole,
  type ToolPermission,
} from "../src/gateway/index.js";
import { mvpTools } from "../src/tools/index.js";

vi.mock("dotenv", () => ({ config: vi.fn() }));

describe("RunBudget", () => {
  it.each([-1, 1.5, Number.NaN])("rejects maxAttempts %s", (value) => {
    expect(() => new RunBudget(value)).toThrow();
  });

  it("counts attempts up to the limit and then refuses without counting", () => {
    const budget = new RunBudget(2);
    expect([budget.tryConsume(), budget.tryConsume(), budget.tryConsume()]).toEqual([true, true, false]);
    expect(budget.attempts).toBe(2);
    expect(budget.remaining).toBe(0);
  });

  it("a zero budget refuses the first attempt", () => {
    expect(new RunBudget(0).tryConsume()).toBe(false);
  });
});

describe("ToolRegistry", () => {
  it("throws on duplicate names", () => {
    expect(() => new ToolRegistry([...mvpTools, mvpTools[0]!])).toThrow(/Duplicate tool name/);
  });

  it("resolves exact names only and lists in registration order", () => {
    const registry = new ToolRegistry(mvpTools);
    expect(registry.get("calculate")?.name).toBe("calculate");
    expect(registry.get("Calculate")).toBeUndefined();
    expect(registry.get("__proto__")).toBeUndefined();
    expect(registry.list().map((t) => t.name)).toEqual(["calculate", "lookup_order", "issue_refund"]);
  });
});

describe("evaluatePolicy", () => {
  it.each<[ToolPermission, CallerRole, string]>([
    ["read", "user", "allow"],
    ["read", "admin", "allow"],
    ["write", "user", "permission_denied"],
    ["write", "admin", "allow"],
    ["approval_required", "user", "approval_required"],
    ["approval_required", "admin", "approval_required"],
  ])("%s / %s -> %s", (permission, role, expected) => {
    expect(evaluatePolicy(permission, role)).toBe(expected);
  });

  it.each([
    ["read", "guest"],
    ["read", "__proto__"],
    ["delete", "admin"],
    ["constructor", "admin"],
  ])("fails closed for unexpected values %s / %s", (permission, role) => {
    expect(evaluatePolicy(permission as ToolPermission, role as CallerRole)).toBe("permission_denied");
  });

  it("only admins can decide approvals", () => {
    expect(canApprove("admin")).toBe(true);
    expect(canApprove("user")).toBe(false);
  });
});

describe("canonicalJson / hashArguments", () => {
  it("sorts keys at every depth and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 1], c: null } })).toBe('{"a":{"c":null,"d":[3,1]},"b":1}');
  });

  it("follows JSON rules for undefined, functions, and toJSON", () => {
    expect(canonicalJson({ a: undefined, b: () => 1, c: [undefined] })).toBe('{"c":[null]}');
    expect(canonicalJson(new Date("2026-01-01T00:00:00.000Z"))).toBe('"2026-01-01T00:00:00.000Z"');
    expect(canonicalJson(undefined)).toBe("null");
  });

  it("allows shared references but rejects cycles", () => {
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(/circular/);
  });

  it("hashes canonical text and returns UNHASHABLE for bigint", () => {
    expect(hashArguments({ a: 1, b: 2 })).toBe(hashArguments({ b: 2, a: 1 }));
    expect(hashArguments({ a: 1n })).toBe(UNHASHABLE);
  });
});

describe("loadConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 1. Stub every config variable (empty string means unset), then load the config module fresh.
  async function load(env: Record<string, string>) {
    vi.stubEnv("GEMINI_API_KEY", env.GEMINI_API_KEY ?? "");
    vi.stubEnv("GEMINI_MODEL", env.GEMINI_MODEL ?? "");
    vi.stubEnv("MAX_TOOL_CALLS", env.MAX_TOOL_CALLS ?? "");
    const { loadConfig } = await import("../src/config/env.js");
    return loadConfig;
  }

  it("applies defaults when variables are unset or empty", async () => {
    const loadConfig = await load({});
    expect(loadConfig()).toEqual({ geminiApiKey: undefined, geminiModel: "gemini-3.8-flash", maxToolCalls: 3 });
  });

  it("parses provided values", async () => {
    const loadConfig = await load({ GEMINI_API_KEY: "k", GEMINI_MODEL: "m", MAX_TOOL_CALLS: "7" });
    expect(loadConfig()).toEqual({ geminiApiKey: "k", geminiModel: "m", maxToolCalls: 7 });
  });

  it.each(["0", "21", "abc", "2.5"])("names the bad variable but never its value (MAX_TOOL_CALLS=%s)", async (value) => {
    const loadConfig = await load({ GEMINI_API_KEY: "sk-secret-value", MAX_TOOL_CALLS: value });
    let message = "";
    try {
      loadConfig();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe("Invalid environment configuration for: MAX_TOOL_CALLS");
    expect(message).not.toContain("sk-secret-value");
  });
});

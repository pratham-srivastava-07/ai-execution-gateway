# Agent Execution Gateway

A small, auditable execution boundary between an LLM agent and application tools.

The model can **propose** a tool call. Only the gateway decides whether it **executes**. Every proposal is resolved against an explicit registry, checked against a role-based policy, validated with Zod, bounded by a per-run budget and a per-tool timeout, and recorded as a structured trace.

The model is never the authority for permissions.

## How a tool call flows

```text
User task ──▶ Gemini (proposes a function call)
                    │
                    ▼
            Agent Execution Gateway
              1. count attempt against run budget
              2. resolve tool in explicit registry
              3. apply permission policy (trusted caller role)
              4. hard-stop approval-required tools
              5. validate arguments with Zod
              6. run handler with timeout
              7. record trace, return normalized result
                    │
                    ▼
            Gemini receives {ok, data} or {ok: false, error}
```

A handler only runs if every check before it passes. Rejected calls are traced with `handlerInvoked: false`.

## Tools

| Tool | Permission | Input | Behavior |
|---|---|---|---|
| `calculate` | `read` | `{operation: add\|subtract\|multiply\|divide, a, b}` | Deterministic arithmetic. Division by zero is rejected by the schema. |
| `lookup_order` | `read` | `{orderId}` (format `ORD-1234`) | Looks up a synthetic in-memory order. Unknown IDs return `not_found`. |
| `issue_refund` | `approval_required` | `{orderId, reason}` | Never executes. Shows that a model cannot bypass policy. |

All order data is synthetic.

## Permission model

| Permission | `user` | `admin` |
|---|---|---|
| `read` | allow | allow |
| `write` | deny | allow |
| `approval_required` | blocked | blocked |

The caller role comes from trusted application context (`--role` flag in the demo), never from model arguments.

## Result statuses

Every gateway call returns a normalized envelope:

```json
{
  "ok": false,
  "toolName": "issue_refund",
  "status": "approval_required",
  "error": { "code": "APPROVAL_REQUIRED", "message": "This action requires external approval." },
  "traceId": "855f075b-97cf-4db9-b46a-419ecb08bb78"
}
```

Statuses: `success`, `unknown_tool`, `invalid_arguments`, `permission_denied`, `approval_required`, `budget_exceeded`, `timeout`, `execution_error`, `not_found`.

The model receives only `{ok: true, data}` or `{ok: false, error: {message}}`. Status codes, trace IDs, and internals stay on the application side.

## Getting started

Requires Node.js 20+.

```bash
npm install
cp .env.example .env   # then set GEMINI_API_KEY
npm run demo
```

The demo has two parts:

1. **Live Gemini run** — the agent handles: *"Look up order ORD-1042, calculate a 15% discount on its total, and then issue a refund if it looks appropriate."* Skipped if `GEMINI_API_KEY` is not set.
2. **Scripted gateway calls** — deterministic proposals that hit each boundary: a valid lookup, an unknown tool, invalid arguments, a refund request, and a call past the budget.

Both parts print the normalized results and one JSON trace line per attempt.

Run as admin:

```bash
npm run demo -- --role admin
```

### Configuration

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `GEMINI_API_KEY` | for the live run | — | Gemini API key. Never printed. |
| `GEMINI_MODEL` | no | `gemini-3.8-flash` | Gemini model ID. |
| `MAX_TOOL_CALLS` | no | `3` | Tool-call attempts allowed per agent run. |

### Scripts

| Command | Purpose |
|---|---|
| `npm run demo` | Run the live and scripted demo. |
| `npm run typecheck` | Type-check with `tsc --noEmit`. |
| `npm test` | Run the Vitest suite. |

## Project structure

```text
src/
├── index.ts              demo entry point, global error handlers
├── agent/run-agent.ts    Gemini loop, system prompt, function declarations
├── gateway/              provider-neutral execution boundary
│   ├── gateway.ts        execution pipeline and timeout
│   ├── registry.ts       explicit tool allowlist
│   ├── policy.ts         role/permission decisions
│   ├── budget.ts         per-run attempt budget
│   ├── trace.ts          in-memory trace collector
│   ├── errors.ts         NotFoundError
│   └── types.ts          shared contracts
├── tools/                calculate, lookup_order, issue_refund
└── config/env.ts         validated environment loading
docs/                     PRD, TRD, architecture, app flow, I/O examples
```

## Design notes

- **Budget counts attempts**, not successes. Unknown, invalid, and denied calls all consume budget, so retry loops are bounded. The agent run stops at the first `budget_exceeded`.
- **Policy runs before argument validation**, so callers without access learn nothing about a tool's schema.
- **Zod is the runtime authority.** Gemini function declarations are generated from the same schemas with `z.toJSONSchema`.
- **The gateway has no Gemini dependency.** Provider-specific code lives in `src/agent`.
- **Timeouts do not cancel work.** Handlers must be bounded and side-effect-safe.
- **No secrets in output.** Error messages are redacted and stack traces are never sent to the model.

## Out of scope

Multi-agent delegation, MCP transport, persistent traces, real authentication, an approval workflow or UI, arbitrary SQL/shell/network tools, streaming, parallel tool execution, and production deployment.

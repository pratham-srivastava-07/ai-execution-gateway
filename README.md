# Dwarpal

[![CI](https://github.com/pratham-srivastava-07/ai-execution-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/pratham-srivastava-07/ai-execution-gateway/actions/workflows/ci.yml)

A small, auditable execution boundary between an LLM agent and application tools.

Dwarpal is a from-scratch, open-source take on a problem I first worked on in production: a middleware between a CRM agent and its tools that decides which actions may run.

The model can **propose** a tool call. Only Dwarpal decides whether it **executes**. Every proposal is resolved against an explicit registry, checked against a role-based policy, validated with Zod, bounded by a per-run budget and a per-tool timeout, and recorded as a structured trace. Sensitive tools are parked for human approval instead of running.

The model is never the authority for permissions.

## How a tool call flows

```text
User task ──▶ Gemini (proposes a function call)
                    │
                    ▼
            Dwarpal (execution gateway)
              1. count attempt against run budget
              2. resolve tool in explicit registry
              3. apply permission policy (trusted caller role)
              4. validate arguments with Zod
              5. approval-required tool? park it, return pending_approval
              6. otherwise run handler with timeout (abort signal on timeout)
              7. record trace, return normalized result
                    │
                    ▼
            Gemini receives {ok, data} or {ok: false, error}

Later, outside the agent run:
  application ──▶ gateway.approve(approvalId, "admin")
                    re-check policy + schema ──▶ run handler ──▶ trace (parentTraceId)
```

A handler only runs if every check before it passes. Rejected and parked calls are traced with `handlerInvoked: false`.

## Tools

| Tool | Permission | Input | Behavior |
|---|---|---|---|
| `calculate` | `read` | `{operation: add\|subtract\|multiply\|divide, a, b}` | Deterministic arithmetic. Division by zero is rejected by the schema. |
| `lookup_order` | `read` | `{orderId}` (format `ORD-1234`) | Looks up a synthetic in-memory order. Unknown IDs return `not_found`. |
| `issue_refund` | `approval_required` | `{orderId, reason}` | Parked for approval. After an admin approves, returns a simulated refund. Mutates nothing. |

All order data is synthetic.

## Permission model

| Permission | `user` | `admin` |
|---|---|---|
| `read` | allow | allow |
| `write` | deny | allow |
| `approval_required` | parked | parked |

The policy is a data table (`POLICY_TABLE` in `src/gateway/policy.ts`). Unknown permissions or roles fail closed. The caller role comes from trusted application context (`--role` flag in the demo), never from model arguments.

## Approvals

An `approval_required` call with valid arguments is parked in an in-memory `ApprovalQueue` and returns `pending_approval` with an `approvalId`. The model sees only *"Submitted for approval. The action has not been executed."*; the approval ID stays on the application side.

```ts
const pending = gateway.pendingApprovals();
await gateway.approve(approvalId, "admin");          // runs the handler
await gateway.reject(approvalId, "admin", "reason"); // never runs it
```

- Only `admin` may approve or reject. A non-admin gets `permission_denied` and the approval stays pending.
- Approvals are single-use. A second decision returns `approval_not_found`.
- Approvals expire (default TTL 15 minutes) and then return `approval_expired`.
- Approve re-resolves the tool, re-checks policy for the original requester, and re-validates the stored arguments.
- Invalid arguments are rejected before they reach the queue.
- Approval decisions do not consume the run budget.

There is no approval UI and the queue is not persisted.

## Result statuses

Every gateway call returns a normalized envelope:

```json
{
  "ok": false,
  "toolName": "issue_refund",
  "status": "pending_approval",
  "error": { "code": "PENDING_APPROVAL", "message": "Submitted for approval. The action has not been executed." },
  "traceId": "1aa33124-63e2-4e1b-94c3-9e60ef92c90d",
  "approvalId": "cbdf24cd-27dd-4cdd-a644-f0783f4090ea"
}
```

Statuses: `success`, `unknown_tool`, `invalid_arguments`, `permission_denied`, `pending_approval`, `approval_rejected`, `approval_expired`, `approval_not_found`, `budget_exceeded`, `timeout`, `execution_error`, `not_found`.

The model receives only `{ok: true, data}` or `{ok: false, error: {message}}`. Status codes, trace IDs, approval IDs, and internals stay on the application side.

## Traces

Each attempt records one trace with: trace ID, run ID, tool name, caller role, timestamps, duration, status, error code, `handlerInvoked`, and `argsHash` (SHA-256 of the canonical JSON of the raw proposed arguments, stable across key order). Approval decisions add `approvalId`, `approverRole`, and `parentTraceId`, which links to the parking trace. Tool names are sanitized and capped at 64 characters, because they are untrusted model strings.

For `execution_error`, the trace keeps an operator-only `internalError`. It passes through the redactor given to the gateway (`new Gateway(registry, traces, { redact })`) and is never sent to the model.

## Getting started

Requires Node.js 22+.

```bash
npm install
cp .env.example .env   # then set GEMINI_API_KEY
npm run demo
```

The demo has two parts:

1. **Live Gemini run** — the agent handles: *"Look up order ORD-1042, calculate a 15% discount on its total, and then issue a refund if it looks appropriate."* Skipped if `GEMINI_API_KEY` is not set.
2. **Scripted gateway calls** — deterministic proposals that hit each boundary: a valid lookup, an unknown tool, invalid arguments, a refund request, and a call past the budget. The parked refund is then approved as `admin`.

Both parts print the normalized results and one JSON trace line per attempt.

Run as admin:

```bash
npm run demo -- --role admin
```

### Demo output (scripted part)

```text
=== Part 2: scripted gateway calls ===
runId=run-scripted-00919c55 role=user budget=4

> lookup_order {"orderId":"ORD-1042"}
{"ok":true,"toolName":"lookup_order","status":"success","data":{"orderId":"ORD-1042","status":"shipped","total":2499},"traceId":"55ebab3c-f732-4d3e-ba70-6c7bb2465ab2"}

> delete_customer {"customerId":"C-123"}
{"ok":false,"toolName":"delete_customer","status":"unknown_tool","error":{"code":"UNKNOWN_TOOL","message":"Tool is not registered."},"traceId":"dac16990-fa99-4768-b729-558a742aa038"}

> lookup_order {"orderId":12345}
{"ok":false,"toolName":"lookup_order","status":"invalid_arguments","error":{"code":"VALIDATION_ERROR","message":"orderId: Invalid input: expected string, received number"},"traceId":"81429a73-7742-4275-b76d-21beee6967f5"}

> issue_refund {"orderId":"ORD-1042","reason":"Damaged product"}
{"ok":false,"toolName":"issue_refund","status":"pending_approval","error":{"code":"PENDING_APPROVAL","message":"Submitted for approval. The action has not been executed."},"traceId":"1aa33124-63e2-4e1b-94c3-9e60ef92c90d","approvalId":"cbdf24cd-27dd-4cdd-a644-f0783f4090ea"}

> lookup_order {"orderId":"ORD-1043"}
{"ok":false,"toolName":"lookup_order","status":"budget_exceeded","error":{"code":"BUDGET_EXCEEDED","message":"Maximum tool-call budget exhausted."},"traceId":"95916761-0a20-480f-a3df-f2b9f086f642"}

> approve cbdf24cd-27dd-4cdd-a644-f0783f4090ea (issue_refund) as admin
{"ok":true,"toolName":"issue_refund","status":"success","data":{"orderId":"ORD-1042","amount":2499,"reason":"Damaged product","refunded":true,"simulated":true},"traceId":"97ebeff4-26f1-4c2f-94a9-5197ed9c7677","approvalId":"cbdf24cd-27dd-4cdd-a644-f0783f4090ea"}
```

Pending and approval trace lines from a run (the second links to the first through `parentTraceId`):

```json
{"traceId":"22367533-1965-47a0-88dc-f1a937d497b1","runId":"run-scripted-22320ef3","toolName":"issue_refund","callerRole":"user","startedAt":"2026-12-13T21:27:02.828Z","endedAt":"2026-12-13T21:27:02.832Z","durationMs":4,"status":"pending_approval","errorCode":"PENDING_APPROVAL","handlerInvoked":false,"argsHash":"151986c2caea9da14243c5f033c2fc2150e7d773240262832f6f72aa3c8fe04d","approvalId":"d1965a84-136d-426f-96e7-80012d3fb36a"}
{"traceId":"705c816f-642e-4be4-b129-d1fe430cb5ed","runId":"run-scripted-22320ef3","toolName":"issue_refund","callerRole":"user","startedAt":"2026-12-13T21:27:02.836Z","endedAt":"2026-12-13T21:27:02.837Z","durationMs":1,"status":"success","handlerInvoked":true,"argsHash":"151986c2caea9da14243c5f033c2fc2150e7d773240262832f6f72aa3c8fe04d","approvalId":"d1965a84-136d-426f-96e7-80012d3fb36a","parentTraceId":"22367533-1965-47a0-88dc-f1a937d497b1","approverRole":"admin"}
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
├── index.ts              demo entry point, global error handlers, secret redactor
├── agent/run-agent.ts    Gemini loop, system prompt, function declarations
├── gateway/              provider-neutral execution boundary
│   ├── gateway.ts        execution pipeline, approve/reject, timeout
│   ├── approvals.ts      in-memory, single-use, TTL-bounded approval queue
│   ├── canonical.ts      canonical JSON and argument hashing
│   ├── registry.ts       explicit tool allowlist
│   ├── policy.ts         role/permission table, approver roles
│   ├── budget.ts         per-run attempt budget
│   ├── trace.ts          in-memory trace collector
│   ├── errors.ts         NotFoundError
│   └── types.ts          shared contracts
├── tools/                calculate, lookup_order, issue_refund, synthetic orders
└── config/env.ts         validated environment loading
test/                     gateway, approvals, agent loop, units, provider isolation
docs/                     TRD, architecture, app flow, I/O examples
bench/agentdojo/          AgentDojo prompt-injection benchmark harness (Python)
web/                      Next.js landing page with a live policy playground
```

## Design notes

- **Budget counts attempts**, not successes. Unknown, invalid, denied, and parked calls all consume budget, so retry loops are bounded. The agent run stops at the first `budget_exceeded`, then makes one final model call with function calling disabled so the model can summarise.
- **Policy runs before argument validation**, so callers without access learn nothing about a tool's schema.
- **Zod is the runtime authority.** Gemini function declarations are generated from the same schemas with `z.toJSONSchema`.
- **The gateway has no Gemini dependency.** Provider-specific code lives in `src/agent`. A test fails if `src/gateway` imports anything but sibling modules, Node built-ins, or `zod`.
- **Timeouts abort a signal.** Handlers receive `context.signal`, aborted when the timeout fires. Cancellation is cooperative: a handler that ignores the signal keeps running, so handlers must still be bounded and side-effect-safe.
- **No secrets in output.** Error messages are redacted and stack traces are never sent to the model.

## Prompt-injection benchmark

`src/decision/` adds a decide-only policy engine with four cumulative policies: v0 registry + RBAC, v1 per-task tool allowlist, v2 argument provenance, v3 side effects after untrusted content need approval. `npm run decide-server -- --policy v2` serves it on `127.0.0.1:8787` as `POST /decide`. `bench/agentdojo/` runs AgentDojo against it and reports attack success rate, false blocks, and latency. See [bench/agentdojo/README.md](bench/agentdojo/README.md).

Status:
- **Scripted ground-truth replay (no model):** argument provenance (v2) cut attack success from 100% to 0%, with 2 of 16 benign tasks blocked. p99 overhead is 2.35 ms per tool call.
- **Live Gemini 2.5 Flash (free tier), reduced run (192 tasks):** 0 of 48 attacks succeeded under every condition, including no defense, so the live run cannot show a reduction on this model. v2 wrongly blocked 4 of 15 benign tasks; AgentDojo's tool_filter blocked 0 of 15.

## Landing page

`web/` is a Next.js site for Dwarpal. Its playground replays recorded AgentDojo attacks through all four policy levels at once, and its console lets a visitor propose a `send_money` call and see the decision. Both run Dwarpal's real `decide()` and Zod schema in the browser; nothing is simulated.

- `web/scripts/sync-core.mjs` copies the decision engine from `src/` into `web/lib/core` before every `dev` and `build`, rewriting only import paths. Do not edit `web/lib/core` by hand.
- `web/scripts/build-scenarios.ts` builds `web/data/scenarios.json` from the replay logs and fails if `decide()` disagrees with any logged decision. Run it from the repo root: `node --import tsx web/scripts/build-scenarios.ts`.

```bash
cd web
npm install
npm run dev
```

## Out of scope

Multi-agent delegation, MCP transport, persistent traces, real authentication, an approval UI or persistent approval queue, arbitrary SQL/shell/network tools, streaming, parallel tool execution, and production deployment.

## License

[MIT](LICENSE)

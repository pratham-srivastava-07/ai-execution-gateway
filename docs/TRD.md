# Technical Requirements Document — Agent Execution Gateway

## 1. Runtime and dependencies
- Node.js 22+ (required by `@google/genai`)
- TypeScript with strict mode
- Gemini API via the official Google Gen AI JavaScript SDK
- Zod for runtime validation
- Vitest for tests
- `tsx` for local TypeScript execution
- No database in the MVP

Suggested packages:
- `@google/genai`
- `zod`
- `dotenv`
- `tsx`
- `typescript`
- `vitest`

## 2. Environment
Required:
- `GEMINI_API_KEY`

Optional:
- `GEMINI_MODEL` — defaults to a current Gemini Flash model supported by the installed SDK.
- `MAX_TOOL_CALLS` — defaults to `3`.

Never print environment variable values. Fail fast with a clear message if the API key is missing.

## 3. Suggested project structure

```text
agent-execution-gateway/
├── CLAUDE.md
├── PRD.md
├── docs/
│   ├── TRD.md
│   ├── app-flow.md
│   └── architecture.md
├── src/
│   ├── index.ts
│   ├── agent/
│   │   └── run-agent.ts
│   ├── gateway/
│   │   ├── gateway.ts
│   │   ├── approvals.ts
│   │   ├── canonical.ts
│   │   ├── registry.ts
│   │   ├── policy.ts
│   │   ├── budget.ts
│   │   ├── errors.ts
│   │   ├── types.ts
│   │   └── trace.ts
│   ├── tools/
│   │   ├── index.ts
│   │   ├── orders.ts
│   │   ├── calculate.ts
│   │   ├── lookup-order.ts
│   │   └── issue-refund.ts
│   └── config/
│       └── env.ts
├── test/
│   ├── gateway.test.ts
│   ├── approvals.test.ts
│   ├── run-agent.test.ts
│   ├── units.test.ts
│   └── isolation.test.ts
├── .env.example
├── package.json
└── tsconfig.json
```

## 4. Core types

### Caller role
`CallerRole = "user" | "admin"`

### Permission class
`ToolPermission = "read" | "write" | "approval_required"`

### Tool definition
A tool definition contains:
- `name: string`
- `description: string`
- `inputSchema: z.ZodType`
- `permission: ToolPermission`
- `timeoutMs: number`
- `handler(input, context): Promise<unknown> | unknown`

### Execution context
Trusted context supplied by the application:
- `runId: string`
- `callerRole: CallerRole`
- `budget`: a shared `RunBudget` object

Handlers receive a separate `ToolContext`: `runId`, `callerRole`, and an `AbortSignal` that fires on timeout.

Do not accept `callerRole` from Gemini arguments.

### Tool call
Untrusted model proposal:
- `name: string`
- `arguments: unknown`

### Gateway result
- `ok: boolean`
- `toolName: string`
- `status: GatewayStatus`
- `data?: unknown`
- `error?: { code: string; message: string }`
- `traceId: string`
- `approvalId?: string` (application-side only; never sent to the model)

## 5. Gateway execution contract
The gateway executes the following sequence:
1. Allocate a trace ID, capture the start time, and hash the raw arguments.
2. Increment/check the run's attempted-call budget.
3. Resolve the tool by exact registry name.
4. Return `unknown_tool` if no definition exists.
5. Check whether the permission class allows this caller; return `permission_denied` if not.
6. Parse arguments with the tool's Zod schema; return `invalid_arguments` on failure.
7. For approval-required tools, park the validated call and return `pending_approval`.
8. Otherwise invoke the handler with validated input and trusted context, bounded by its timeout. Abort the handler's signal on timeout.
9. Normalize handler output or exception into a gateway result.
10. Record trace outcome and duration on every path.

Approval decisions (`approve(approvalId, approverRole)`, `reject(approvalId, approverRole, reason)`):
1. Look up the approval. Unknown or already-decided IDs return `approval_not_found`; expired ones return `approval_expired`.
2. Only an `admin` approver may decide; others get `permission_denied` and the approval stays pending.
3. Consume the approval (single use).
4. Reject: record the reason and return `approval_rejected`. The handler never runs.
5. Approve: re-resolve the tool, re-check policy for the original requester, re-validate the stored arguments, then run the handler with a timeout.
6. Record a trace linked to the parking trace through `parentTraceId`. Approval decisions do not consume the run budget.

The implementation may factor these steps into helper functions, but the externally observable ordering must remain consistent. The budget check occurs before handler invocation and counts denied/invalid attempts as attempts.

## 6. Policy rules
| Permission | user | admin | MVP behavior |
|---|---:|---:|---|
| `read` | allow | allow | Execute after validation |
| `write` | deny | allow | Execute after validation |
| `approval_required` | park | park | Return `pending_approval`; execute only after an admin approves |

The policy is a data table (`POLICY_TABLE`). Unknown permissions or roles fail closed to `permission_denied`. The `approval_required` row must not be interpreted as permission granted to an admin: an admin caller is parked like anyone else. Approvals are in-memory, single-use, and expire (default TTL 15 minutes).

## 7. Gemini integration
- Define Gemini function declarations from the registered tool metadata.
- Use JSON-compatible schemas for Gemini declarations. Zod remains the authoritative runtime validator inside the gateway.
- The model's function-call name and arguments are treated as untrusted.
- Each function call is passed to the gateway individually.
- Return the gateway's normalized result as the function response.
- Bound the number of model/tool round trips. The run budget is authoritative even if Gemini emits multiple calls in one response.
- Do not let provider-specific types leak into the gateway package.

SDK method names and response shapes can change; verify them against the installed `@google/genai` version rather than inventing compatibility wrappers.

## 8. Tool contracts

### `calculate`
Input:
- `expression: string`

Behavior:
- For the MVP, support only a small, explicit arithmetic grammar or a safe arithmetic parser.
- Do not use `eval`, `Function`, shell execution, or arbitrary JavaScript evaluation.
- If safe parsing cannot be completed within the timebox, use a constrained operation schema (`operation`, `a`, `b`) instead.

Permission: `read`.

### `lookup_order`
Input:
- `orderId: string`

Behavior:
- Look up an order in a small synthetic in-memory map.
- Return only safe demonstration fields such as order ID, status, and total.
- Unknown order IDs return a controlled not-found result.

Permission: `read`.

### `issue_refund`
Input:
- `orderId: string`
- `reason: string`

Behavior:
- Do not mutate anything.
- It exists to demonstrate policy enforcement.
- Gateway must return `pending_approval` before handler invocation.
- After approval, the handler confirms the order exists and returns a simulated refund record (`refunded: true`, `simulated: true`).

Permission: `approval_required`.

## 9. Testing requirements
Minimum tests:
1. Registered read tool executes for `user`.
2. Registered read tool executes for `admin`.
3. Unknown tool is rejected.
4. Invalid arguments are rejected and handler is not invoked.
5. Write tool is rejected for `user`.
6. Approval-required tool never invokes its handler.
7. Budget is consumed by attempted calls and blocks calls after the limit.
8. Handler timeout returns `timeout`.
9. Handler exception returns `execution_error`.
10. Trace is recorded for success and failure paths.
11. Approve runs the handler once; reject, double approve, expired approvals, and non-admin approvers never run it.
12. `src/gateway` imports no provider SDK (`test/isolation.test.ts`).

## 10. Implementation constraints
- Keep the implementation small enough for a 30–40 minute live build.
- Avoid abstractions that are not needed for the demo.
- No database, UI, external search service, MCP transport, or deployment pipeline.
- If time is constrained, prioritize gateway correctness and tests over a sophisticated agent loop.
- Every TypeScript function must have a procedural-step comment immediately above its declaration.

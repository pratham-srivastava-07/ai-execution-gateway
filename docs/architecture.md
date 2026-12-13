# Architecture — Agent Execution Gateway

## 1. System boundary

```text
                    ┌──────────────────────┐
User task ─────────▶│   Agent / Gemini     │
                    │  reasoning + routing │
                    └──────────┬───────────┘
                               │ proposed function call
                               ▼
                    ┌──────────────────────┐
                    │  Agent Execution     │
                    │      Gateway         │
                    ├──────────────────────┤
                    │ Tool registry        │
                    │ Zod validation       │
                    │ Permission policy    │
                    │ Run-call budget      │
                    │ Timeout boundary     │
                    │ Trace collector      │
                    └──────────┬───────────┘
                               │ authorized + validated input
                 ┌─────────────┼──────────────┐
                 ▼             ▼              ▼
           calculate      lookup_order    issue_refund
             (read)          (read)       (after approval)
```

## 2. Responsibility boundaries

### Agent layer
- Owns the Gemini client and provider-specific message format.
- Supplies tool declarations to Gemini.
- Extracts model-proposed function calls.
- Sends every proposal to the gateway.
- Converts gateway results into Gemini function responses.
- Stops when final text is returned or the run budget is exhausted.

The agent layer does not execute tool handlers directly and does not make authorization decisions.

### Gateway layer
- Owns the trusted execution boundary.
- Resolves registered tool definitions.
- Applies policy using trusted caller context.
- Validates raw arguments with Zod.
- Enforces run budgets and per-tool timeouts.
- Normalizes results and records traces.

### Tool layer
- Contains small application capabilities.
- Exposes a schema, permission class, timeout, and handler through registration.
- Does not know about Gemini or provider-specific request types.
- Does not make its own authorization decisions.

## 3. Key design decisions

### Explicit registry
Only registered capabilities are callable. This is an allowlist, not dynamic function lookup.

### Policy before argument parsing
The gateway checks whether the caller may invoke the capability before parsing or executing its arguments. Approval-required tools are stopped before handler invocation. The implementation should avoid exposing detailed validation behavior to callers who are not authorized to use a tool.

### Zod at the trust boundary
Model output is runtime data. Static TypeScript types do not validate it. Each registered tool's schema is authoritative.

### Budget counts attempts
Every proposed call consumes budget, including unknown, invalid, or denied calls. This limits loops and prevents repeated invalid calls from being free.

### Approval-required parks the call
A tool marked `approval_required` never runs from `execute`. The gateway validates the arguments, parks the call in an in-memory `ApprovalQueue`, and returns `pending_approval`. Application code may later call `gateway.approve` or `gateway.reject` with a trusted approver role. Only `admin` may decide. Approvals are single-use and expire. On approve the gateway re-resolves the tool, re-checks policy, and re-validates the stored arguments before running the handler. The model never sees the approval ID and cannot approve anything.

### Trace every attempt
The gateway records a trace even when it rejects a call before handler invocation. This makes policy behavior observable and testable. Each trace carries a SHA-256 hash of the canonical JSON of the proposed arguments. Approval decisions link to the parking trace through `parentTraceId`. Tool names are sanitized and capped at 64 characters. For `execution_error`, a redacted `internalError` is kept for operators and never sent to the model.

### Provider isolation
Gemini-specific SDK types stay in the agent/provider layer. The gateway uses provider-neutral contracts. `test/isolation.test.ts` fails if `src/gateway` imports anything other than sibling modules, Node built-ins, or `zod`.

### Cooperative cancellation
Each handler receives an `AbortSignal` that the gateway aborts when the tool timeout fires. Handlers that honour it stop their work; the gateway does not forcibly kill code.

## 4. Trust boundaries
Untrusted:
- User task text.
- Gemini function-call names.
- Gemini function-call arguments.
- Tool output when it is later returned to the model.

Trusted:
- Tool registry built by application code.
- Tool schemas and permission metadata.
- Caller role supplied by the application.
- Run ID and execution budget.
- Gateway policy implementation.

## 5. Threat model for the MVP
The gateway is designed to prevent:
- Calling an unregistered capability.
- Passing malformed arguments into a handler.
- Invoking write-classified tools as a non-admin caller.
- Automatically invoking approval-required tools.
- Unbounded tool-call loops.
- Silent or untraceable tool failures.

The MVP does not claim to provide:
- Strong tenant isolation.
- Authentication or identity proofing.
- Sandboxing for arbitrary tool code.
- Forced cancellation of timed-out handlers that ignore their abort signal.
- Protection against malicious behavior inside trusted tool handlers.
- Durable audit logging.

## 6. Extension points (not implemented)
- Persist traces to PostgreSQL.
- Add tenant-scoped tool registries and policy.
- Persist the approval queue and add a human approval UI.
- Add rate limits and concurrency limits.
- Add idempotency keys for side-effecting tools.
- Add MCP adapters that expose the same registry or gateway contracts.
- Add evaluation datasets and replay from recorded traces.

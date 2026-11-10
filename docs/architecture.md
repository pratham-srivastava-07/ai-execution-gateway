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
             (read)          (read)       (approval only)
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

### Approval-required is a hard stop
The MVP does not implement an approval service. A tool marked `approval_required` always returns that state and never invokes its handler.

### Trace every attempt
The gateway records a trace even when it rejects a call before handler invocation. This makes policy behavior observable and testable.

### Provider isolation
Gemini-specific SDK types stay in the agent/provider layer. The gateway uses provider-neutral contracts.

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
- Cancellation guarantees for timed-out side effects.
- Protection against malicious behavior inside trusted tool handlers.
- Durable audit logging.

## 6. Extension points (not implemented)
- Persist traces to PostgreSQL.
- Add tenant-scoped tool registries and policy.
- Add human approval tokens and an approval queue.
- Add rate limits and concurrency limits.
- Add idempotency keys for side-effecting tools.
- Add MCP adapters that expose the same registry or gateway contracts.
- Add evaluation datasets and replay from recorded traces.

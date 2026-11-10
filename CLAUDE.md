# Agent Execution Gateway — Project Knowledge

## Project identity
- Project name: Agent Execution Gateway.
- Purpose: a small, auditable execution boundary between an LLM agent and application tools.
- Primary use case: demonstrate safe tool execution, not build a general-purpose agent framework.
- Runtime: Node.js with TypeScript.
- LLM provider: Google Gemini API.
- Validation: Zod.
- Tests: Vitest.
- Persistence: none in the MVP. Execution traces are kept in memory and printed as structured JSON.
- The gateway is the authority for whether a proposed tool call may execute. The model is never the authority for permissions.

## Domain vocabulary
- **Agent**: the model-driven component that decides which tool to call.
- **Tool**: an application capability registered with the gateway.
- **Tool definition**: a tool's stable name, description, input schema, permission classification, and execution handler.
- **Tool call**: a model-proposed invocation containing a tool name and untrusted arguments.
- **Gateway**: the trusted boundary that resolves tools, validates arguments, checks policy, enforces execution limits, invokes handlers, and records outcomes.
- **Execution context**: trusted runtime metadata supplied by the application, such as the caller's role and remaining tool-call budget.
- **Trace**: structured record of a tool call's lifecycle and outcome.
- **Approval-required**: a policy outcome that prevents execution until an external approval mechanism exists. The MVP reports this state; it does not implement an approval workflow.

## Core invariants
1. The model may propose a tool call; only the gateway may authorize and execute it.
2. Tool names must resolve through the explicit registry. Unknown tools never execute.
3. Arguments are untrusted and must pass the registered Zod schema before a handler runs.
4. Authorization is evaluated by the gateway using trusted execution context, never by model-supplied arguments.
5. A denied, invalid, unknown, timed-out, or failed tool call must not be reported as a successful execution.
6. Every gateway execution attempt produces a trace outcome, including failures that occur before handler invocation.
7. The gateway enforces a maximum number of tool calls per agent run.
8. Tool handlers do not receive direct access to the Gemini client or agent loop.
9. The MVP tools are local deterministic functions. No external search, database, payment, or production customer system is connected.
10. No secrets, API keys, or environment variable values may appear in logs or traces.

## Permission model
- `read`: may execute for a caller with the `user` or `admin` role.
- `write`: may execute only for an `admin` role in the MVP.
- `approval_required`: never executes automatically in the MVP; the gateway returns an explicit approval-required result.
- Tool permission metadata is declared at registration time and cannot be overridden by the model.

## Tool catalogue for the MVP
- `calculate`: read-classified deterministic arithmetic tool.
- `lookup_order`: read-classified lookup against a small, hard-coded demonstration dataset.
- `issue_refund`: approval-required demonstration tool. It must not mutate data or execute in the MVP; it exists to demonstrate that a model request cannot bypass policy.

## Data handling
- Demonstration order records are synthetic.
- Tool outputs should be concise, structured JSON-compatible values.
- Do not store personal or real customer information.
- Treat model-generated arguments and text as untrusted input.

## Engineering conventions
- TypeScript strict mode is enabled.
- Use named exports.
- Keep the gateway independent from the Gemini SDK. Provider-specific request/response handling belongs in the provider/agent layer.
- Keep tool schemas, policy decisions, and execution outcomes explicit and typed.
- Prefer small functions with one responsibility.
- Use Zod at the runtime boundary; TypeScript types alone do not validate runtime model output.
- Errors returned to the model must be safe and actionable. Do not return stack traces, environment values, or internal secrets.
- Use structured trace fields rather than relying only on free-form console messages.
- Every TypeScript function must have a comment immediately above it documenting its procedural execution steps in order. The comment should describe what the function does, not merely restate its name.
- Update the relevant documents when an invariant, permission rule, tool contract, or user-visible flow changes.

## Out of scope
- Multi-agent delegation.
- MCP transport/server implementation.
- Persistent trace storage or dashboards.
- OAuth, tenant isolation, or production identity management.
- Human approval UI or approval queue.
- Arbitrary SQL, shell, filesystem, browser, or network tools.
- Streaming responses, parallel tool execution, and long-running jobs.
- Production deployment, billing, and rate limiting.

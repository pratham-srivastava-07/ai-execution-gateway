# Product Requirements Document — Agent Execution Gateway

## 1. Product summary
Build a compact execution gateway that sits between a Gemini-powered agent and application tools. The model can request tool execution, but the gateway independently validates the request, applies permissions and budgets, executes only registered handlers, and records an auditable trace.

The product demonstrates the core engineering problem behind agent harnesses: controlling what an agent can do, not merely prompting it to behave.

## 2. Problem
A model-generated tool call is untrusted input. If an application executes it directly, malformed arguments, unauthorized actions, unknown tools, repeated calls, and opaque failures can cross the boundary into application code.

The gateway creates one consistent enforcement point for these concerns.

## 3. Target user
A developer building an LLM-powered application who needs a small, inspectable layer between model decisions and application capabilities.

## 4. MVP goals
1. Register tools with a name, description, Zod input schema, permission class, and handler.
2. Accept a proposed tool call from the agent layer.
3. Reject unknown tools and invalid arguments.
4. Enforce role-based permission rules and approval-required policy.
5. Enforce a per-run tool-call budget and per-tool timeout.
6. Return a normalized success or failure result.
7. Emit a structured trace for each attempted execution.
8. Demonstrate the flow end-to-end through Gemini function calling.

## 5. Non-goals
- Building a general agent framework or multi-agent system.
- Implementing MCP protocol transport.
- Connecting to real customer, payment, CRM, or production systems.
- Implementing a human approval UI or a persistent approval queue. (An in-memory approval queue with programmatic approve/reject exists.)
- Persisting traces to a database.
- Building a frontend, dashboard, or authentication service.
- Supporting arbitrary code execution, shell commands, SQL, or unrestricted HTTP requests.

## 6. Primary user story
As an application developer, I want all model-proposed tool calls to pass through a gateway so that malformed or unauthorized requests cannot directly invoke application capabilities, and so that I can inspect what happened.

## 7. Functional requirements

### FR-1: Tool registry
- The application registers a fixed set of tools at startup.
- Each tool declares a unique name, description, Zod schema, permission class, timeout, and handler.
- Duplicate tool names are rejected during registry construction.

### FR-2: Input validation
- The gateway resolves the requested tool by exact name.
- It validates the raw argument object against the tool's Zod schema.
- Invalid input returns a validation failure and does not invoke the handler.

### FR-3: Authorization
- The gateway receives caller role from trusted application context.
- `read` tools are allowed for `user` and `admin`.
- `write` tools are allowed only for `admin`.
- `approval_required` tools are never executed automatically. A valid request is parked for approval and returns `pending_approval`.
- Only an `admin` approver can approve or reject a parked request. Approvals are single-use and expire.
- The model cannot supply or alter caller role.

### FR-4: Execution budget
- Each agent run has a configured maximum number of tool-call attempts.
- The budget is checked before execution.
- Once exhausted, subsequent requests are rejected without invoking a handler.
- The budget applies to attempted calls, not just successful calls, to prevent retry loops from bypassing the limit.

### FR-5: Timeout
- Each tool has a configured timeout.
- If a handler exceeds the timeout, the gateway returns a timeout result and records it.
- The MVP uses local deterministic handlers; timeout behavior is tested with a deliberately delayed test handler.
- On timeout the gateway aborts the handler's `AbortSignal`. Cancellation is cooperative: handlers must honour the signal, and must still be bounded and side-effect-safe.

### FR-6: Normalized result
Every gateway call returns a stable envelope containing:
- `ok`
- `toolName`
- `status`
- `data` when successful
- `error` when unsuccessful
- `traceId`

Statuses include `success`, `unknown_tool`, `invalid_arguments`, `permission_denied`, `pending_approval`, `approval_rejected`, `approval_expired`, `approval_not_found`, `budget_exceeded`, `timeout`, `execution_error`, and `not_found`.

### FR-7: Trace
Each attempted call records:
- trace ID
- run ID
- tool name requested
- caller role
- start and end timestamps
- duration in milliseconds
- outcome status
- whether the handler was invoked
- SHA-256 hash of the canonical JSON of the proposed arguments
- for approval decisions: approval ID, approver role, and the parent trace ID of the parked request
- for `execution_error`: a redacted, operator-only internal error

Trace data must not contain API keys or full environment configuration.

### FR-8: Agent integration
- Gemini receives the registered tool declarations.
- The agent layer forwards Gemini's proposed function calls to the gateway.
- Tool results are returned to Gemini in the expected function-response format.
- The agent loop stops when the model returns a normal text response or the run budget is exhausted. On budget exhaustion it makes one final call with function calling disabled, so the model can summarise.

## 8. Demo acceptance criteria
The MVP is complete when a developer can run one command and demonstrate:
1. Gemini calls `lookup_order` and receives a structured result.
2. A malformed `lookup_order` argument is rejected before handler execution.
3. A request for `issue_refund` returns `pending_approval` and does not run. After an admin approves it, it returns a simulated refund and performs no mutation.
4. A tool-call budget prevents further execution after the configured limit.
5. A structured trace shows the tool name, outcome, duration, and handler-invocation flag.

## 9. Success criteria
- Every tool execution path passes through the gateway.
- No handler runs for unknown, invalid, denied, pending-approval, rejected, expired, or budget-exceeded requests.
- Tests cover the policy and validation boundaries.
- The end-to-end demo can be completed in approximately 30–40 minutes of focused implementation.

## 10. Demo narrative
Show the difference between an agent that can ask to do something and an application that is willing to let it happen. The model proposes; the gateway validates, authorizes, budgets, executes, and records.


export interface ToolCall {
  name: string;
  arguments: unknown;
}

"arguements": {
    "order_id": "ORD-1042"
  }


  function toolIdentify(ToolCall) {
    if (arguements == "object" && 'ordder_id' in arguments) {
        
    }
  }

  "get_orders" -> "bbuiejhudjoijd"
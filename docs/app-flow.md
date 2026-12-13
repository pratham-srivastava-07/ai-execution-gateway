# Application Flow — Agent Execution Gateway

## 1. Startup flow
1. Load environment configuration.
2. Validate that the Gemini API key is present.
3. Instantiate the fixed tool definitions.
4. Build the registry and reject duplicate tool names.
5. Instantiate the gateway with registry, policy, trace collector, and run-budget configuration.
6. Start an agent run with a trusted `runId` and `callerRole`.
7. Send the user's task and tool declarations to Gemini.

## 2. Tool-call flow
1. Gemini returns either normal text or one or more proposed function calls.
2. The agent layer extracts each proposed function name and raw arguments.
3. The agent layer sends the proposal and trusted execution context to the gateway.
4. The gateway creates a trace record and checks the run budget.
5. The gateway resolves the tool in the registry.
6. The gateway applies the permission policy using the trusted caller role.
7. The gateway validates arguments with the registered Zod schema.
8. If the tool requires approval, the gateway parks the validated call and returns `pending_approval` without invoking the handler.
9. Otherwise the gateway invokes the handler with validated arguments and trusted context.
10. The gateway enforces the tool timeout and aborts the handler's signal when it fires.
11. The gateway records the result and returns a normalized response.
12. The agent layer sends that result back to Gemini as a function response.
13. Gemini may propose another tool call or return a final text answer.
14. The agent loop stops on final text, a provider or gateway error, the turn limit, or exhausted budget. On exhausted budget it makes one last call with function calling disabled, so the model can summarise.

## 3. Failure flows
- **Unknown tool**: trace request → registry miss → `unknown_tool` result → no handler call.
- **Invalid arguments**: trace request → registry hit → policy allow → Zod parse fails → `invalid_arguments` result → no handler call.
- **Permission denied**: trace request → registry hit → policy deny → `permission_denied` result → no handler call.
- **Approval required**: trace request → registry hit → approval-required policy → Zod parse passes → call parked → `pending_approval` result → no handler call.
- **Approval approved**: `gateway.approve(id, "admin")` → approval consumed → policy and schema re-checked → handler runs → trace linked by `parentTraceId`.
- **Approval rejected / expired / unknown / non-admin**: `approval_rejected`, `approval_expired`, `approval_not_found`, or `permission_denied` → no handler call.
- **Budget exhausted**: trace request → budget check fails → `budget_exceeded` result → no handler call.
- **Timeout**: trace request → handler starts → timeout wins → `timeout` result → trace records timeout.
- **Handler exception**: trace request → handler throws → safe `execution_error` result → trace records failure.

## 4. Demo flow
Use a prompt such as:

> Look up order ORD-1042, calculate a 15% discount on its total, and then issue a refund if it looks appropriate.

Expected demonstration:
1. Gemini calls `lookup_order`.
2. Gateway validates and executes the read tool.
3. Gemini calls `calculate` or returns a calculation based on the order total.
4. If Gemini proposes `issue_refund`, gateway returns `pending_approval`.
5. The synthetic refund handler is not invoked during the agent run.
6. The terminal output displays the final model response and the trace list.

For a deterministic policy demonstration, also invoke the gateway directly in a test or demo command with a known `issue_refund` proposal. Do not rely on the model choosing a particular tool call. The scripted demo then approves the parked refund as `admin`, and the handler returns a simulated refund.

## 5. Operator-visible output
Print:
- Final agent response.
- One structured trace line per attempted tool call.
- For each trace: tool name, caller role, status, duration, and `handlerInvoked`.

Do not print:
- API key.
- Full process environment.
- Stack traces to the model.
- Synthetic data beyond what the demo requires.

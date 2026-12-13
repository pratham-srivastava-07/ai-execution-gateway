# ai-execution-gateway — TODO

Repo: https://github.com/pratham-srivastava-07/ai-execution-gateway
Ordered by impact. Each item has a verify step.

## 1. Test suite (README claims one exists; none does)

- [x] Add `test/gateway.test.ts` covering every status:
  - [x] `success` — valid `lookup_order`
  - [x] `unknown_tool` — unregistered name
  - [x] `unknown_tool` — prototype names (`__proto__`, `constructor`, `toString`)
  - [x] `invalid_arguments` — wrong type, extra field (`.strict()`), divide by zero
  - [x] `permission_denied` — `write` tool as `user`
  - [x] `approval_required` — `issue_refund` as both `user` and `admin`
  - [x] `budget_exceeded` — call N+1 with budget N; rejected calls still consume budget
  - [x] `timeout` — handler that never resolves (use fake timers)
  - [x] `not_found` — `NotFoundError` message passed through
  - [x] `execution_error` — handler throws generic error; message is the default, not the thrown one
- [x] Assert `handlerInvoked: false` on every rejected path, `true` only after validation passes.
- [x] Assert policy runs before validation (denied caller gets `permission_denied`, not a schema error).
- [x] Unit tests for `RunBudget`, `ToolRegistry` (duplicate names throw), `evaluatePolicy` (full matrix), `loadConfig` (error names vars, never values).
- [x] `run-agent` tests with a mocked `GoogleGenAI`: final text, budget stop, provider error, gateway error, `toModelResponse` hides status/traceId.

Verify: `npm test` green; `npm run typecheck` green.

## 2. Real approval flow (replace the hard block)

- [x] Add `ApprovalQueue`: on `approval_required`, validate args first, then park `{approvalId, call, context snapshot, createdAt}`.
- [x] Return status `pending_approval` with `approvalId` (model sees only "submitted for approval").
- [x] `gateway.approve(approvalId, approverRole)` — re-checks policy, runs handler, records a trace linked via `parentTraceId`.
- [x] `gateway.reject(approvalId, approverRole, reason)` (approver role added so only admins can reject) — records a trace, handler never runs.
- [x] Approvals expire (TTL) and are single-use.
- [x] Demo: scripted refund → pending → approve as admin → executes.

Verify: tests for approve, reject, double-approve, expired approval, invalid args never reach the queue.

## 3. Auditable traces

- [x] Add `argsHash` (SHA-256 of canonical JSON of the raw proposed args) to `TraceRecord`.
- [x] Add operator-only `internalError` (redacted message) for `execution_error`; never sent to the model. Fix the bare `catch {}` in `gateway.ts`.
- [x] Truncate/sanitize `toolName` in traces (untrusted model string, cap ~64 chars).
- [ ] Optional: `TraceSink` interface + JSONL file sink, keeping in-memory as default. — skipped: persistent traces are out of scope in CLAUDE.md

Verify: tests check hash is stable across key order, internalError absent from `toModelResponse`, long names truncated.

## 4. Cancellable timeouts

- [x] Add `signal: AbortSignal` to `ToolContext`.
- [x] Abort the controller when the timeout fires.
- [x] Update README "Timeouts do not cancel work" note.

Verify: test handler observes `signal.aborted === true` after timeout.

## 5. Data-driven policy

- [x] Replace the `if` chain in `policy.ts` with a table `Record<ToolPermission, Record<CallerRole, PolicyDecision>>`, or per-tool `allowedRoles`.
- [x] Keep `approval_required` behaviour identical.

Verify: existing policy matrix tests still pass unchanged.

## 6. Graceful budget exhaustion

- [x] On `budget_exhausted`, make one final model call with no tools so the model summarises what happened.
- [x] Return `stopReason: "budget_exhausted"` plus `finalText`.

Verify: mocked-agent test gets final text after budget stop.

## 7. Second provider adapter

- [ ] Add `src/agent/anthropic.ts` (or OpenAI) using the same `Gateway` and Zod-generated schemas. — skipped by decision; only the isolation test was built
- [ ] `--provider gemini|anthropic` flag in demo. — skipped with the adapter
- [x] Keep `src/gateway/` with zero provider imports (add a test or lint rule).

Verify: demo runs scripted part with either provider; gateway has no provider deps.

## 8. Repo hygiene

- [x] `CLAUDE.md` is committed but listed in `.gitignore` — pick one. (Checked: `.gitignore` does not list it; nothing to change.)
- [x] Add `LICENSE` (MIT).
- [x] Add `.github/workflows/ci.yml`: install, typecheck, test on Node 22 and 24 (`@google/genai` 3 requires Node 22+).
- [x] Paste real demo output into README.
- [ ] Set GitHub repo description + topics. — not done: needs a GitHub change by the repo owner
- [ ] Optional: make it a library — remove `private`, add `exports` for `src/gateway`, build to `dist/`. — skipped by decision

Verify: CI badge green on README.

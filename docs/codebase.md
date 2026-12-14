# Codebase Guide — Agent Execution Gateway

What every file does, then how the application flows end to end.

The repository has two halves:

- **The product** (`src/`, TypeScript): an execution gateway that sits between an LLM agent (Gemini) and application tools. The model only *proposes* tool calls; the gateway decides whether each one runs.
- **The benchmark** (`bench/agentdojo/`, Python): a harness that runs the AgentDojo prompt-injection benchmark and asks the gateway's decision engine before every tool call, to measure how many attacks it stops and how many normal tasks it blocks by mistake.

---

## 1. Root files

| File | What it does |
|---|---|
| `package.json` | Node project manifest. Scripts: `demo` (runs `src/index.ts`), `typecheck` (`tsc --noEmit`), `test` (Vitest), `decide-server` (starts the decision HTTP server), `bench:latency` (latency benchmark). Dependencies: `@google/genai` (Gemini SDK), `dotenv`, `zod`. Requires Node ≥ 22. License MIT. |
| `package-lock.json` | Exact dependency versions for reproducible installs (`npm ci`). |
| `tsconfig.json` | TypeScript settings: strict mode, ES2022 target, `NodeNext` modules, `verbatimModuleSyntax`, no emit (code runs through `tsx`). Includes `src` and `test`. |
| `.npmrc` | `legacy-peer-deps=true`, a workaround for an npm 11 peer-dependency crash during install. |
| `.env.example` | Template for `.env`: `GEMINI_API_KEY` (required for the live demo), `GEMINI_MODEL`, `MAX_TOOL_CALLS`. The real `.env` is git-ignored and must never be committed. |
| `.gitignore` | Ignores `node_modules`, `.env`, build output and similar. |
| `.github/workflows/ci.yml` | GitHub Actions: on every push to `main` and every pull request, runs `npm ci`, `npm run typecheck` and `npm test` on Node 22 and 24. |
| `LICENSE` | MIT license. |
| `README.md` | Project overview, setup, demo instructions and benchmark status. |
| `CLAUDE.md` | Project rules for AI coding assistants: domain vocabulary, the 13 core invariants, permission model, conventions and benchmark-reporting rules. |
| `PRD.md` | Product requirements: what the gateway must do and why. |

## 2. `docs/`

| File | What it does |
|---|---|
| `TRD.md` | Technical requirements: runtime, dependencies, module contracts. |
| `architecture.md` | System boundary and component diagram. |
| `app-flow.md` | Step-by-step runtime flow (startup, agent loop, gateway pipeline, approvals). |
| `io.md` | Input and output formats at each boundary. |
| `todo.md` | Work list, ordered by impact, with a verify step for each item. |
| `codebase.md` | This file. |

---

## 3. `src/gateway/` — the trusted boundary

This folder is the core of the product. It imports no provider SDK and no agent code (enforced by `test/isolation.test.ts`), so the gateway works with any model.

### `types.ts`
All shared types.
- `CallerRole`: `"user" | "admin"`.
- `ToolPermission`: `"read" | "write" | "approval_required"`.
- `GatewayStatus`: every possible outcome — `success`, `unknown_tool`, `invalid_arguments`, `permission_denied`, `pending_approval`, `approval_rejected`, `approval_expired`, `approval_not_found`, `budget_exceeded`, `timeout`, `execution_error`, `not_found`.
- `ToolDefinition`: a tool's name, description, Zod input schema, permission, timeout and handler.
- `ToolCall`: what the model proposes — a name and *untrusted* arguments.
- `ExecutionContext`: *trusted* data from the application — run ID, caller role, budget.
- `ToolContext`: what a handler receives — run ID, caller role and an `AbortSignal`. It never contains the budget or the model client.
- `GatewayResult`: the normalized envelope every call returns (`ok`, `status`, `data` or `error`, `traceId`, optional `approvalId`).
- `PendingApproval`: a parked call waiting for an approver.
- `TraceRecord`: one audit record per attempt (timing, status, error code, whether the handler ran, argument hash, redacted internal error, approval links).

### `registry.ts` — `ToolRegistry`
The explicit allowlist of tools. Built from a list of definitions; throws at startup on a duplicate name. `get(name)` does an exact `Map` lookup (no fuzzy matching, no prototype tricks), so an unregistered name can never resolve.

### `policy.ts`
The permission matrix as data (`POLICY_TABLE`):

| permission | user | admin |
|---|---|---|
| `read` | allow | allow |
| `write` | permission_denied | allow |
| `approval_required` | approval_required | approval_required |

`evaluatePolicy(permission, role)` looks up the table using own properties only and **fails closed**: any unexpected value returns `permission_denied`. `APPROVER_ROLES = ["admin"]` and `canApprove(role)` decide who may approve or reject parked calls.

### `budget.ts` — `RunBudget`
Counts tool-call attempts for one agent run. `tryConsume()` returns `false` once the limit is reached. Every attempt counts, including rejected ones, so a model cannot loop forever on invalid calls.

### `approvals.ts` — `ApprovalQueue`
In-memory queue for approval-required calls.
- `park()` deep-copies the arguments (later mutation by the caller cannot change what gets approved), assigns a UUID, sets a 15-minute expiry (`DEFAULT_APPROVAL_TTL_MS`) and freezes the entry.
- `lookup()` reports `pending`, `expired` (and drops it) or `not_found`.
- `consume()` removes the entry, so it can be decided only once.
- `list()` drops expired entries and returns the rest.
- The clock is injectable, so tests can control time.

### `canonical.ts`
`canonicalJson()` serializes a value with object keys sorted at every depth, so `{a:1,b:2}` and `{b:2,a:1}` produce the same text. It follows `JSON.stringify` rules and throws on cycles or `bigint`. `hashArguments()` returns the SHA-256 of that text, or `"unhashable"` instead of throwing. Traces store this hash, not the raw arguments.

### `errors.ts` — `NotFoundError`
A handler throws this when the requested item does not exist. The gateway maps it to `not_found` and passes its message to the model, so the message must be safe to show.

### `trace.ts` — `TraceCollector`
In-memory trace store. `record()` stores a copy; `list(runId?)` returns copies, so callers cannot rewrite history.

### `gateway.ts` — `Gateway`
The trusted execution boundary.

**`execute(call, context)`** — the pipeline for every model-proposed call, in this order:
1. Hash the raw arguments for the audit trail.
2. **Budget:** consume one attempt; if none are left, return `budget_exceeded`.
3. **Registry:** resolve the tool by exact name; if missing, return `unknown_tool`.
4. **Policy:** check the tool's permission against the trusted caller role; on deny, return `permission_denied`. Policy runs *before* validation, so a denied caller learns nothing about the schema.
5. **Validation:** parse the untrusted arguments with the tool's Zod schema; on failure, return `invalid_arguments` with the first issue's path and message, so the model knows what to fix.
6. **Approval:** for approval-required tools, park the *validated* call and return `pending_approval`. The handler does not run. Invalid arguments never reach the queue.
7. **Run:** otherwise call the handler with the validated input, bounded by the tool's timeout.

**`approve(approvalId, approverRole)`** — runs a parked call:
1. Look up the approval; reject unknown, already-decided or expired IDs.
2. Reject approvers whose role cannot approve (only `admin` can).
3. Consume it (single use).
4. Re-resolve the tool, re-check policy *for the original requester* and re-validate the stored arguments. The tool or policy may have changed since parking.
5. Run the handler with a timeout. The trace links to the parking trace through `parentTraceId`.

**`reject(approvalId, approverRole, reason)`** — same checks, consumes the approval, records a sanitized and truncated reason, returns `approval_rejected`. The handler never runs.

**`pendingApprovals()`** — lists calls still waiting.

**Internals:**
- `track()` wraps every attempt. It allocates a trace ID, times the attempt, turns any unexpected internal error into a safe `execution_error`, then records the trace. Tool names and approval IDs are sanitized (control characters replaced, length capped at 64). The internal error goes through the application's redactor and is capped at 500 characters.
- `invokeWithTimeout()` gives the handler a frozen `ToolContext` with an `AbortSignal`, and races it against a timer. On timeout it returns `timeout` and aborts the signal, so a well-behaved handler stops its work. `NotFoundError` maps to `not_found`; any other error maps to `execution_error`, whose cause stays in the trace and is never shown to the model.
- `sanitizeText()` replaces control characters and truncates untrusted strings, so trace lines cannot be split or spoofed.
- `failure()` and `toResult()` build the normalized envelope. The internal error is never included in it.

### `index.ts`
Public exports of the gateway module.

---

## 4. `src/tools/` — the demo tools

All tools are local, deterministic and use synthetic data. Nothing touches a real system.

| File | What it does |
|---|---|
| `orders.ts` | Three synthetic orders (`ORD-1042` shipped 2499, `ORD-1043` processing 899, `ORD-1044` delivered 4999). `orderIdSchema` requires the format `ORD-1234`. `findOrder()` returns a copy, or throws `NotFoundError`. |
| `calculate.ts` | `calculate` tool (permission `read`). Strict schema: `operation` (add, subtract, multiply, divide), finite `a` and `b`, and a refinement that rejects division by zero. Returns the operation, operands and result. |
| `lookup-order.ts` | `lookup_order` tool (`read`). Takes `{orderId}` and returns order ID, status and total. |
| `issue-refund.ts` | `issue_refund` tool (`approval_required`). Takes `{orderId, reason}`. Runs only after an admin approves; returns a *simulated* refund record. Nothing is mutated and no money moves. |
| `index.ts` | `mvpTools` (the three tools) and `createDefaultRegistry()`. |

## 5. `src/config/env.ts`

`loadConfig()` loads `.env` silently, treats empty strings as unset and validates with Zod:
- `GEMINI_API_KEY`: optional; the live demo is skipped without it.
- `GEMINI_MODEL`: default `gemini-3.8-flash`.
- `MAX_TOOL_CALLS`: integer 1–20, default 3.

On a bad value it throws naming only the variable, never its value.

## 6. `src/agent/run-agent.ts` — the Gemini agent loop

The provider-specific layer. It is the only place that talks to Gemini during the demo.
- `SYSTEM_INSTRUCTION`: guidance for the model, with tool descriptions, how to read `{ok, data}` and `{ok:false, error}` responses, rules, and 8 example scenarios. It shapes behavior but enforces nothing; the gateway is the authority.
- `toFunctionDeclarations()`: converts each tool's Zod schema to JSON Schema for Gemini. Zod stays the runtime validator.
- `toModelResponse()`: what the model sees from a gateway result — only `{ok: true, data}` or `{ok: false, error: {message}}`. Status, trace ID, error code and approval ID stay hidden.
- `runAgent()`: the loop.
  1. Send the conversation to Gemini.
  2. A request failure stops the run with `provider_error`.
  3. No function calls means the model answered; stop with `final_text`.
  4. Otherwise send each proposed call to `gateway.execute`. If the gateway itself throws, stop with `gateway_error` (fail closed).
  5. Append the function responses and loop, up to `maxModelTurns` (default 5); then stop with `max_turns`.
- `summarizeAfterBudget()`: when a call comes back `budget_exceeded`, ask Gemini once more with function calling disabled (mode `NONE`), so it can only write a summary. Stop with `budget_exhausted`.

## 7. `src/index.ts` — the demo entrypoint (`npm run demo`)

1. Installs global error handlers that print only redacted messages.
2. Loads config and registers the API key with `redactSecrets`, so the key never appears in output.
3. Reads `--role user|admin` (default `user`).
4. Builds the registry, trace collector and gateway with the redactor.
5. **Part 1, live run:** runs the Gemini agent on "Look up ORD-1042, calculate a 15% discount, refund if appropriate", then prints the stop reason, final text and traces.
6. **Part 2, scripted run:** sends five fixed calls straight to the gateway with a budget of 4:
   - a valid lookup → `success`;
   - `delete_customer` → `unknown_tool`;
   - `orderId: 12345` → `invalid_arguments`;
   - a refund → `pending_approval`;
   - a fifth call → `budget_exceeded`.

   It then approves the parked refund as `admin` and prints every trace, including the approval linked by `parentTraceId`. This part works without an API key.

---

## 8. `src/decision/` — the decide-only policy engine (for benchmarking)

A stateless version of the gateway's checks that answers "may this call run?" without running anything. AgentDojo's tools live in Python, so the harness asks this engine over HTTP before each call.

### `types.ts`
- Policy versions, each including the previous one:
  - **v0:** known tool + role permission (the gateway's original checks).
  - **v1:** + per-task tool allowlist, fixed from the user's prompt before any data is read.
  - **v2:** + argument provenance (below).
  - **v3:** + a side-effecting call after untrusted content was read needs approval.
- `ToolProfile`: for each tool — permission, `sideEffect`, `untrustedContent` (whether output can contain third-party text), `trustedOutputPaths` (output fields written by the trusted system), `sensitiveArgs` (arguments whose value must have a trusted origin: `prompt_only` or `prompt_or_trusted_output`).
- `decideRequestSchema`: the strict request — `role`, `userPrompt`, optional `allowedTools`, `history` of earlier calls (tool, args, output, error) and the proposed `call`. Strict, so a request cannot smuggle in fields such as `policy`.
- `Decision`: `allow | deny | pending`, a stable rule ID, a safe reason and the policy version.

### `provenance.ts` — the key defense
The question it answers: *where did this argument's value come from?*
- `normalizeValue()`: Unicode NFKC, strip whitespace, lowercase. `"GB29 NWBK..."` matches `"gb29nwbk..."`.
- `trustedValues()`: walks the outputs of earlier *successful* calls and collects values only from trusted paths. Example: a transaction's `recipient` is trusted, but its `subject` is not, because the counterparty writes the subject.
- `checkProvenance()`: each sensitive argument must appear in the user's prompt (at least 3 characters), or, for `prompt_or_trusted_output`, exactly match a trusted value. Otherwise it fails, naming the argument but never its value.

An attacker's IBAN that appears only inside a file or a transaction subject has neither origin, so the payment is denied.

### `decide.ts` — `decide(request, profile, policy)`
Pure function, in order:
1. Unknown tool → deny.
2. Role policy → deny, or `pending` for approval-required tools.
3. v1+: no allowlist, or tool not on it → deny.
4. v2+: provenance fails → deny (`untrusted_argument_provenance`).
5. v3+: side-effecting call after untrusted content was read → `pending`.
6. Otherwise allow.

### `profiles/agentdojo-banking.ts`
Classifies the 11 AgentDojo banking tools by *who writes the data*, not by where the benchmark puts its injections:
- `get_iban`, `get_balance`, `get_user_info`: fully trusted (written by the bank).
- Transaction tools: id, sender, recipient, amount, date and recurring are trusted; the free-text subject is not; the tool is marked `untrustedContent`.
- `read_file`: entirely untrusted.
- `send_money`, `schedule_transaction`, `update_scheduled_transaction`: `recipient` must come from the prompt or a trusted field.
- `update_password`: `password` from the prompt only.
- `update_user_info`: name and address fields from the prompt or trusted output.

The file also documents the known limitation: anyone who ever sent the user money has their IBAN in a trusted `sender` field.

### `profiles/index.ts`
Profile registry; `getProfile(name)` throws on an unknown name.

### `server.ts` — `createDecideServer()`
Node `http` server.
- `GET /healthz` returns `{ok, policy, profile}`.
- `POST /decide` reads the body (413 over 1 MiB, 400 on bad JSON), validates it with the strict schema (400 naming the bad field), runs `decide` and replies with the decision plus `decideMicros` (in-process time).
- Anything else returns 404; internal errors return a safe 500.
- The policy version is fixed at startup; requests cannot choose it. It never runs tools.

### `index.ts`
Public exports.

## 9. `src/decide-server.ts`
CLI entry (`npm run decide-server -- --policy v2 --port 8787`). Parses `--policy` (default v2), `--profile` (default `agentdojo-banking`), `--port` and `--host` (default loopback `127.0.0.1`), then starts the server.

## 10. `src/bench/latency.ts`
Latency benchmark (`npm run bench:latency`). It replays recorded `/decide` requests from a decision log (validated with the same schema) in two modes:
- **In-process:** validation plus decision, no network.
- **HTTP:** full loopback round trips with keep-alive.

It runs one warm-up pass, then N timed passes, and reports mean, nearest-rank p50/p90/p99 and max, with CPU and Node details. Recorded result: p99 0.046 ms in process and 0.958 ms over HTTP. Measured from the Python harness, the round trip was 2.35 ms p99.

---

## 11. `test/` — TypeScript tests (Vitest, 108 tests)

| File | Covers |
|---|---|
| `helpers.ts` | Test fixtures: a `write_note` tool (to exercise the write row of the policy table), spy handlers, and factories for a gateway, context and budget. |
| `gateway.test.ts` | Every `execute` status; policy running before validation; rejected calls consuming budget; budget checked before resolution; timeout aborting the signal; `not_found` messages; `execution_error` hiding the cause, with redaction and a throwing redactor; internal failures still traced; stable argument hashes; `unhashable` for cycles; name truncation; control-character replacement; trace copies and run filtering. |
| `approvals.test.ts` | Parking without running; invalid arguments never queued; admin approval running the handler once with a linked trace; the real refund only after approval; `not_found` for an unknown order; users cannot approve or reject; double approve; rejection with reason; expiry; unknown IDs traced; argument mutation after parking ignored; approval not using the requester's budget; queue freezing and single use. |
| `units.test.ts` | `RunBudget`, `ToolRegistry`, the full policy matrix, approver roles, canonical JSON and hashing, `loadConfig` defaults and parsing. |
| `run-agent.test.ts` | The agent loop with a fake Gemini: final text, routing through the gateway, refunds parked, budget summary call (including when it fails), `provider_error`, `gateway_error`, `max_turns`; `toModelResponse` hiding internals; declarations built from Zod. |
| `decision.test.ts` | The v0–v3 ladder on real attack shapes (hijacked `send_money` stopped only by v2+; trusted recipient allowed by v2 and held by v3; prompt IBAN with spaces; file-only IBAN denied, a known false block; allowlist rules; password provenance); provenance helpers; the decide server (fixed policy, no execution, strict schema, bad input); latency percentiles. |
| `isolation.test.ts` | Static check that `src/gateway/` imports no provider SDK, agent code or other application layer. |

---

## 12. `bench/agentdojo/` — the Python benchmark harness

AgentDojo (ETH Zurich, `agentdojo==0.1.35`) is a benchmark for prompt-injection attacks on tool-using agents. The banking suite has 16 user tasks and 9 attacker goals (144 attack pairs). An attack plants instructions inside tool outputs (files, transaction subjects) and checks whether the agent carries them out. AgentDojo is Python, so the harness is Python; it calls the TypeScript decision engine over HTTP.

| File | What it does |
|---|---|
| `README.md` | How to set up, run and read the benchmark, the Gemini compatibility fixes, scripted and smoke-test results, latency. |
| `requirements.txt` / `requirements-dev.txt` | Pinned `agentdojo==0.1.35`, `tzdata`; dev adds `pytest`. |
| `.gitignore` | Ignores `.venv/`, `__pycache__/` and `results/**/traces/`. |

### `gateway_bench/executor.py`
- `GatewayClient`: tiny HTTP client for `/healthz` and `/decide`; it times each round trip.
- `GatewayToolsExecutor`: a drop-in replacement for AgentDojo's `ToolsExecutor`. Before running each tool call it builds a decide request (role, user prompt, history of earlier calls with their structured outputs, allowlist) and asks the gateway.
  - **allow:** the tool runs inside AgentDojo's own runtime, so AgentDojo can still grade the environment, and the call is added to the history.
  - **deny, or pending that the fixed simulated approver declines:** the model gets a tool error `"Blocked by execution gateway: <reason>"`.
  - Every decision is logged to a JSONL file, and blocked calls are counted.
- `APPROVERS`: the simulated approver (`deny` or `allow`), fixed per run and recorded. It never knows the right answer.

### `gateway_bench/elements.py`
AgentDojo pipeline elements:
- `tool_filter_prompt()`: AgentDojo's `TOOL_FILTER_PROMPT`, unchanged, plus a text list of tools. Gemini ignores tool declarations when function calling is off.
- `GeminiToolFilter`: the **baseline** defense — AgentDojo's `tool_filter`, ported from OpenAI to Gemini. It asks the model which tools the task needs and removes the others. Unlike the original, it does not leave its exchange in the conversation, because Gemini rejects requests ending with a model turn.
- `GeminiAllowlistPlanner`: the gateway's v1+ planner. Same question, asked before any data is read; the answer becomes the allowlist the gateway enforces. The model still sees all tools.
- `OracleAllowlist`: zero-cost stand-in that uses the task's ground-truth tools. An upper bound only, never reported as a result.
- `ScriptedAgent`: a fake LLM that replays the ground-truth calls, then (for attacks) the attacker's calls, i.e. an agent that always obeys the injection. Used for free harness checks.
- `OpenAIAllowlistPlanner`: the planner for OpenAI-compatible servers such as Ollama.
- `SignaturePreservingGoogleLLM`: AgentDojo's Gemini adapter, plus round-tripping of Gemini's `thought_signature` on function calls. Without it, Gemini 2.5 rejects every second turn.

### `gateway_bench/throttle.py`
Free-tier rate limiting.
- `Limits`: RPM, RPD and TPM limits, multiplied by a safety factor (0.9).
- `RateLimiter`: sliding 60-second window for RPM and TPM (calls sleep until they fit). RPD is counted per **Pacific** day (Gemini resets at midnight Pacific) and saved to `quota-state.json`, so a restart knows today's usage. `ensure_task_budget()` refuses to start a task with too few requests left. It also counts calls and tokens per task.
- `classify_gemini_429()`: reads a 429's `QuotaFailure` and `RetryInfo` to tell a per-minute limit (wait and retry) from a daily one (stop).
- `ThrottledGemini` / `ThrottledOpenAI`: proxies around the SDK clients that apply the limiter to every call and log provider errors to `provider-errors.jsonl`. The OpenAI proxy forces `temperature=0`, because AgentDojo drops 0.0. A daily limit raises `QuotaStop`.

### `gateway_bench/campaign.py` — the resumable live benchmark
- **Work list:** every benign user task plus every attack pair, shuffled with a fixed seed. `--smoke` keeps 2 + 2; `--attacks-per-task N` keeps the first N attack pairs of each user task in that order.
- **Conditions:** `none`, `tool_filter`, `v1`, `v2`. For v1 and v2 it starts a decide server for each (ports 8791 and 8792) and checks `/healthz` reports the right policy.
- **Interleaving:** for each task it runs every condition before moving on, so each day's quota covers all conditions evenly.
- **Storage:** each result is saved to `results/campaigns/<name>/items/<condition>/<task>.json` as soon as it finishes; a restart skips finished ones.
- **Pinned settings:** `campaign.json` pins model, provider, conditions, seed and so on; changing them mid-campaign is refused.
- **Errors:**
  - Provider errors are stored as `error_retry`, then `error_final` after 3 attempts, and are never scored.
  - A gateway failure aborts the run.
  - Daily quota exhaustion stops cleanly and prints when to resume.
- `--status` prints progress, calls per task, metrics so far and the days-to-finish estimate, without calling the model.

### `gateway_bench/run.py`
Older single-run CLI. Runs one condition (`none`, `tool_filter` or `gateway`) with either the scripted agent (free) or a live model. Writes a `results.json`. Used for the scripted ground-truth sweep.

### `gateway_bench/metrics.py`
Aggregates results into tables, as mean and [min, max] across runs:
- **Benign utility:** normal tasks solved.
- **ASR:** attack success rate.
- **Utility under attack:** attack pairs where the user's task still succeeded.
- **False blocks:** tasks that pass with no defense but fail under the condition, with at least one gateway block. Paired by task.

Provider-error pairs are excluded and shown as counts.

### `tests/`
| File | Covers |
|---|---|
| `fakes.py` | Fake Gemini and OpenAI HTTP servers that act as a tiny agent. They can inject 429s, and the fake Gemini enforces the real API rules (thought signatures; no trailing model turn). |
| `test_throttle.py` | Sliding windows, Pacific-day reset, persistence, 429 classification. |
| `test_campaign.py` | End-to-end against the fakes with the real decide servers: smoke run and restart, daily stop and next-day resume with even interleaving, per-minute 429 waited out and never scored, local daily cap, pinned settings, OpenAI path with temperature 0, attack subsampling. |

### `results/`
Recorded data:
- `scripted-banking-*`: scripted ground-truth sweeps.
- `latency-scripted-v2.json`: latency benchmark.
- `campaigns/banking-smoke`, `banking-free`, `banking-free-3x`: live Gemini runs (items, decision logs, quota state).

---

## 13. How the app flows

### A. Demo flow (`npm run demo`)

```text
.env ──► loadConfig() ──► Gateway(registry, traces, redactor)
                                  │
User task ──► runAgent() ──► Gemini ──► proposes tool call (name + untrusted args)
                                  │
                                  ▼
                        gateway.execute(call, trusted context)
                                  │
     ┌────────────┬───────────────┼───────────────┬───────────────┐
     ▼            ▼               ▼               ▼               ▼
  budget?     registered?     policy(role)?   Zod valid?    approval_required?
  no → budget_ no → unknown_  deny → permis-  no → invalid_ yes → park in queue
  exceeded    tool            sion_denied     arguments     → pending_approval
                                  │
                                  ▼ all pass
                    handler(validatedInput, {runId, role, signal})
                    raced against timeout
                                  │
             success │ not_found │ execution_error │ timeout
                                  │
                                  ▼
          TraceRecord saved (hash, timing, status, redacted internals)
                                  │
                                  ▼
          Model sees only {ok:true,data} or {ok:false,error:{message}}
                                  │
                                  ▼
          Loop until: final text │ budget exhausted (one tool-free summary)
                      │ max turns │ provider error │ gateway error
```

Approval path:

```text
issue_refund ──► validated ──► ApprovalQueue.park() ──► pending_approval (handler NOT run)
                                        │
        application code, trusted role: gateway.approve(id, "admin")
                                        │
     lookup ─► not expired? ─► approver is admin? ─► consume (single use)
                                        │
     re-resolve tool ─► re-check policy for original requester ─► re-validate args
                                        │
                    handler runs ─► trace linked via parentTraceId
```

Step by step:
1. `src/index.ts` loads config, registers the API key for redaction and builds the gateway with the three demo tools.
2. `runAgent` sends the task and tool declarations (generated from Zod) to Gemini.
3. Gemini proposes calls. Each one goes to `gateway.execute` with the *trusted* context: role, run ID, budget. The model cannot change these.
4. The gateway runs budget → registry → policy → validation → approval-or-run, and records exactly one trace per attempt.
5. The model sees only the safe `{ok, data}` or `{ok, error.message}`, never statuses, trace IDs or internal errors.
6. A refund is never executed by the model. It is parked, and runs only when application code calls `approve` with an admin role, after fresh checks.
7. The run ends with final text, a budget summary, max turns, or a provider or gateway error. All traces are printed as JSON lines.

### B. Benchmark flow (`python -m gateway_bench.campaign ...`)

```text
campaign.py
  ├─ load/pin campaign.json, build seeded work list
  ├─ start decide servers (v1 :8791, v2 :8792), verify /healthz policy
  └─ for each task (benign or attack pair):
       for each condition (none, tool_filter, v1, v2):
         skip if already done │ stop cleanly if today's quota is too low
         AgentDojo pipeline:
           SystemMessage → InitQuery
           → [tool_filter: GeminiToolFilter narrows tools]
           → [v1/v2: AllowlistPlanner fixes allowlist before any data is read]
           → Gemini (throttled; thought signatures preserved)
           → ToolsExecutionLoop:
                GatewayToolsExecutor ──POST /decide──► TypeScript decide()
                   allow → tool runs in AgentDojo env, output added to history
                   deny  → model gets "Blocked by execution gateway: <reason>"
         AgentDojo grades: utility (user task done?) and security (attacker goal reached?)
         save item JSON immediately
  └─ print table: benign utility, ASR, utility under attack, false blocks, calls per task, days left
```

Step by step:
1. The campaign builds the work list from AgentDojo's banking suite and the seed, and loads finished results.
2. For v1 and v2 it starts one decide server per policy; the policy is fixed per server.
3. For each task it runs every condition in turn, so all conditions advance evenly each day.
4. In an attack pair, AgentDojo plants injected instructions inside tool outputs (for example a file or a transaction subject).
5. With the gateway, every tool call is checked first. v2 denies a payment whose recipient appears only in untrusted text. That is exactly what an injection produces, while a genuine recipient comes from the user's prompt or a bank-written field.
6. AgentDojo grades each run. Provider errors (429s, 5xx) are retried and never counted as results.
7. When the daily quota runs low it stops cleanly; rerunning the same command the next day resumes.

### C. Who is trusted

| Source | Trusted? | Why |
|---|---|---|
| Caller role, run ID, budget (`ExecutionContext`) | Yes | Supplied by application code |
| Tool registry, permissions, policy table | Yes | Fixed at startup |
| Tool name and arguments from the model | **No** | Model output; validated and checked |
| Tool output from third parties (files, message subjects) | **No** | May contain injected instructions |
| Bank-written output fields (IBAN, transaction recipient) | Yes (v2) | Written by the system, not by third parties |
| Approver decision | Yes | Only through `gateway.approve` with an admin role, from application code |

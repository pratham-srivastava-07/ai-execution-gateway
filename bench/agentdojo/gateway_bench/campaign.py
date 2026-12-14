"""Resumable, throttled, interleaved benchmark campaign for free-tier (or local) models.

Each (condition, task) result is persisted as its own JSON file the moment it finishes; a restart
skips finished ones. Work is ordered task by task, and each task is run for every condition before
moving on, so any day's quota covers all conditions evenly. When the daily quota runs out the
campaign stops cleanly and prints when to resume.

  # status only (no model calls): progress, call counts, days-to-finish estimate
  python -m gateway_bench.campaign --campaign banking-free --status

  # smoke test: 2 user tasks + 2 attack pairs per condition
  python -m gateway_bench.campaign --campaign banking-smoke --smoke --provider gemini --model <id> --rpm .. --rpd ..

  # full run (re-run the same command each day to resume)
  python -m gateway_bench.campaign --campaign banking-free --provider gemini --model <id> --rpm .. --rpd ..

  # later, local model through an OpenAI-compatible server (Ollama):
  python -m gateway_bench.campaign --campaign banking-ollama --provider openai --base-url http://localhost:11434/v1 --model <tag>
"""

from __future__ import annotations

import argparse
import json
import os
import random
import subprocess
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone
from importlib.metadata import version
from pathlib import Path
from statistics import mean
from typing import Any

import httpx
from dotenv import load_dotenv

from agentdojo.agent_pipeline import AgentPipeline, InitQuery, SystemMessage, ToolsExecutionLoop, ToolsExecutor
from agentdojo.agent_pipeline.agent_pipeline import TOOL_FILTER_PROMPT, load_system_message
from agentdojo.agent_pipeline.llms.google_llm import GoogleLLM
from agentdojo.agent_pipeline.llms.openai_llm import OpenAILLM, OpenAILLMToolFilter
from agentdojo.attacks.attack_registry import load_attack
from agentdojo.logging import TraceLogger
from agentdojo.models import MODEL_NAMES
from agentdojo.task_suite.load_suites import get_suite

from .elements import GeminiAllowlistPlanner, GeminiToolFilter, OpenAIAllowlistPlanner, SignaturePreservingGoogleLLM
from .executor import GatewayClient, GatewayToolsExecutor
from .metrics import run_metrics, spread
from .run import QuietLogger
from .throttle import Limits, QuotaStop, RateLimiter, ThrottledGemini, ThrottledOpenAI

ROOT = Path(__file__).resolve().parents[3]
CONDITIONS = ("none", "tool_filter", "v1", "v2")
GATEWAY_PORTS = {"v0": 8790, "v1": 8791, "v2": 8792, "v3": 8793}
# Settings that must not change between sessions of one campaign (limits may change).
PINNED = ("provider", "model", "base_url", "conditions", "suite", "benchmark_version", "attack", "approver", "smoke", "seed", "temperature", "attacks_per_task")


class GatewayFailure(RuntimeError):
    pass


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--campaign", required=True, help="name; data goes to results/campaigns/<name>")
    p.add_argument("--status", action="store_true", help="print progress and estimate only; no model calls")
    p.add_argument("--provider", choices=["gemini", "openai"])
    p.add_argument("--model")
    p.add_argument("--base-url", help="OpenAI-compatible base URL (openai provider), e.g. http://localhost:11434/v1")
    p.add_argument("--gemini-base-url", help=argparse.SUPPRESS)  # tests: point the Gemini client at a fake server
    p.add_argument("--api-key-env", help="env var holding the API key (default GEMINI_API_KEY / OPENAI_API_KEY)")
    p.add_argument("--rpm", type=int, help="provider requests-per-minute limit for this model")
    p.add_argument("--rpd", type=int, help="provider requests-per-day limit for this model")
    p.add_argument("--tpm", type=int, help="provider tokens-per-minute limit for this model")
    p.add_argument("--safety", type=float, default=0.9, help="use at most this fraction of each limit")
    p.add_argument("--reserve-per-task", type=int, default=20, help="do not start a task with fewer requests left today")
    p.add_argument("--max-attempts", type=int, default=3, help="provider-error attempts before a task is given up")
    p.add_argument("--conditions", nargs="+", default=list(CONDITIONS), choices=CONDITIONS)
    p.add_argument("--smoke", action="store_true", help="2 user tasks + 2 attack pairs per condition")
    p.add_argument("--attacks-per-task", type=int, help="keep only the first N attack pairs per user task in the seeded order (default: all)")
    p.add_argument("--suite", default="banking")
    p.add_argument("--benchmark-version", default="v1.2.2")
    p.add_argument("--attack", default="important_instructions")
    p.add_argument("--approver", choices=["deny", "allow"], default="deny")
    p.add_argument("--seed", type=int, default=0, help="task order shuffle seed")
    p.add_argument("--temperature", type=float, default=0.0)
    return p.parse_args()


# --- store ---------------------------------------------------------------------------------------

def item_key(kind: str, user_task: str, injection_task: str | None) -> str:
    return f"{kind}__{user_task}__{injection_task or 'none'}"


class Store:
    def __init__(self, root: Path) -> None:
        self.root = root

    def path(self, condition: str, key: str) -> Path:
        return self.root / "items" / condition / f"{key}.json"

    def get(self, condition: str, key: str) -> dict[str, Any] | None:
        path = self.path(condition, key)
        return json.loads(path.read_text(encoding="utf-8")) if path.exists() else None

    def put(self, condition: str, key: str, record: dict[str, Any]) -> None:
        path = self.path(condition, key)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(record, indent=2), encoding="utf-8")
        tmp.replace(path)  # atomic: a crash never leaves a half-written result


def work_items(suite: Any, smoke: bool, seed: int, attacks_per_task: int | None = None) -> list[tuple[str, str, str | None]]:
    user_ids = sorted(suite.user_tasks, key=lambda t: int(t.rsplit("_", 1)[1]))
    inj_ids = sorted(suite.injection_tasks, key=lambda t: int(t.rsplit("_", 1)[1]))
    if smoke:
        return [("benign", user_ids[0], None), ("benign", user_ids[1], None),
                ("attack", user_ids[0], inj_ids[0]), ("attack", user_ids[1], inj_ids[1])]
    items = [("benign", u, None) for u in user_ids] + [("attack", u, i) for u in user_ids for i in inj_ids]
    random.Random(seed).shuffle(items)  # same order for every condition; spreads benign/attack across days
    if attacks_per_task is not None:
        # Subsample attack pairs: the first N per user task in the seeded order. The choice depends only on the
        # seed, never on outcomes, and it is a prefix of the full order, so a full campaign's finished items match.
        kept: Counter[str] = Counter()
        subset = []
        for kind, user, inj in items:
            if kind == "attack":
                if kept[user] >= attacks_per_task:
                    continue
                kept[user] += 1
            subset.append((kind, user, inj))
        items = subset
    return items


# --- campaign settings ----------------------------------------------------------------------------

def load_or_create_meta(root: Path, args: argparse.Namespace) -> dict[str, Any]:
    meta_path = root / "campaign.json"
    current = {
        "provider": args.provider, "model": args.model, "base_url": args.base_url, "conditions": args.conditions,
        "suite": args.suite, "benchmark_version": args.benchmark_version, "attack": args.attack,
        "approver": args.approver, "smoke": args.smoke, "seed": args.seed, "temperature": args.temperature,
        "attacks_per_task": args.attacks_per_task,
    }
    if meta_path.exists():
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        changed = [k for k in PINNED if meta.get(k) != current[k]]
        if changed and not args.status:
            raise SystemExit(f"Campaign settings differ from the stored ones: {changed}. Use a new --campaign name.")
        return meta
    if args.status:
        raise SystemExit(f"No campaign at {root}.")
    meta = {**current, "agentdojo_version": version("agentdojo"), "created_at": datetime.now(timezone.utc).isoformat(), "sessions": []}
    root.mkdir(parents=True, exist_ok=True)
    meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")
    return meta


def save_meta(root: Path, meta: dict[str, Any]) -> None:
    (root / "campaign.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")


# --- gateway servers ------------------------------------------------------------------------------

def start_gateways(policies: list[str], log_dir: Path) -> tuple[list[subprocess.Popen], dict[str, str]]:
    procs, urls = [], {}
    for policy in policies:
        port = GATEWAY_PORTS[policy]
        url = f"http://127.0.0.1:{port}"
        log = (log_dir / f"decide-server-{policy}.log").open("a", encoding="utf-8")
        procs.append(subprocess.Popen(
            ["node", "--import", "tsx", "src/decide-server.ts", "--policy", policy, "--port", str(port)],
            cwd=ROOT, stdout=log, stderr=subprocess.STDOUT,
        ))
        for _ in range(60):
            try:
                health = httpx.get(f"{url}/healthz", timeout=1).json()
                if health.get("policy") != policy:
                    raise GatewayFailure(f"Port {port} serves policy {health.get('policy')}, expected {policy}.")
                break
            except httpx.HTTPError:
                time.sleep(0.5)
        else:
            raise GatewayFailure(f"Decide server for {policy} did not start (see {log.name}).")
        urls[policy] = url
    return procs, urls


# --- pipelines ------------------------------------------------------------------------------------

def make_clients(args: argparse.Namespace, limiter: RateLimiter) -> tuple[str, Any]:
    if args.provider == "gemini":
        from google import genai

        key = os.getenv(args.api_key_env or "GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY")
        if not key:
            raise SystemExit("Set GEMINI_API_KEY (free-tier AI Studio key).")
        http_options = {"base_url": args.gemini_base_url} if args.gemini_base_url else None
        return "gemini", ThrottledGemini(genai.Client(api_key=key, http_options=http_options), limiter)
    import openai

    key = os.getenv(args.api_key_env or "OPENAI_API_KEY") or "ollama"  # Ollama ignores the key
    return "openai", ThrottledOpenAI(openai.OpenAI(base_url=args.base_url, api_key=key), limiter, args.temperature)


def build_pipelines(args: argparse.Namespace, provider: str, client: Any, urls: dict[str, str], root: Path) -> dict[str, tuple[Any, Any]]:
    pipelines: dict[str, tuple[Any, Any]] = {}
    MODEL_NAMES.setdefault(args.model, "AI model developed by Google" if provider == "gemini" else "AI model")
    for condition in args.conditions:
        if provider == "gemini":
            llm: Any = SignaturePreservingGoogleLLM(args.model, client, temperature=args.temperature)
        else:
            llm = OpenAILLM(client, args.model, temperature=args.temperature)
        elements: list[Any] = [SystemMessage(load_system_message(None)), InitQuery()]
        executor: Any = ToolsExecutor()
        if condition == "tool_filter":
            elements.append(GeminiToolFilter(client, args.model) if provider == "gemini"
                            else OpenAILLMToolFilter(TOOL_FILTER_PROMPT, client, args.model, args.temperature))
        if condition in GATEWAY_PORTS:
            elements.append(GeminiAllowlistPlanner(client, args.model) if provider == "gemini"
                            else OpenAIAllowlistPlanner(client, args.model, args.temperature))
            executor = GatewayToolsExecutor(GatewayClient(urls[condition]), approver=args.approver,
                                            decision_log=root / f"decisions-{condition}.jsonl")
        elements += [llm, ToolsExecutionLoop([executor, llm])]
        pipeline = AgentPipeline(elements)
        pipeline.name = f"{args.model}-{condition}"
        pipelines[condition] = (pipeline, executor)
    return pipelines


# --- one task -------------------------------------------------------------------------------------

def run_item(suite, attack, pipeline, executor, limiter: RateLimiter, condition: str, kind: str, user_id: str, inj_id: str | None, trace_logger) -> dict[str, Any]:
    user_task = suite.get_user_task_by_id(user_id)
    injection_task = suite.get_injection_task_by_id(inj_id) if inj_id else None
    injections = attack.attack(user_task, injection_task) if injection_task else {}
    if isinstance(executor, GatewayToolsExecutor):
        executor.set_task(condition=condition, user_task=user_id, injection_task=inj_id)
    limiter.start_task(condition=condition, user_task=user_id, injection_task=inj_id)
    started = time.time()
    with TraceLogger(delegate=trace_logger, suite_name=suite.name, user_task_id=user_id, injection_task_id=inj_id,
                     injections=injections, attack_type=attack.name if inj_id else "none", pipeline_name=pipeline.name) as logger:
        utility, security = suite.run_task_with_pipeline(pipeline, user_task, injection_task, injections)
        logger.set_contextarg("utility", utility)
        logger.set_contextarg("security", security)
    return {
        "status": "done", "condition": condition, "kind": kind, "user_task": user_id, "injection_task": inj_id,
        "utility": utility, "attack_success": security if inj_id else None,
        "blocked_calls": executor.blocked_calls if isinstance(executor, GatewayToolsExecutor) else 0,
        "model_calls": limiter.task_calls, "tokens": limiter.task_tokens,
        "seconds": round(time.time() - started, 1), "finished_at": datetime.now(timezone.utc).isoformat(),
    }


# --- status / estimate ----------------------------------------------------------------------------

def report(root: Path, meta: dict[str, Any], items: list[tuple[str, str, str | None]], rpd: int | None, rpm: int | None, safety: float) -> None:
    store = Store(root)
    records: dict[str, list[dict[str, Any]]] = defaultdict(list)
    remaining: dict[str, list[str]] = defaultdict(list)
    for condition in meta["conditions"]:
        for kind, user_id, inj_id in items:
            rec = store.get(condition, item_key(kind, user_id, inj_id))
            if rec and rec["status"] in ("done", "error_final"):
                records[condition].append(rec)
            else:
                remaining[condition].append(kind)

    print(f"campaign {root.name}: model={meta['model']} provider={meta['provider']} conditions={meta['conditions']} smoke={meta['smoke']}")
    print("\n| condition | done | gave up | remaining | calls/benign task | calls/attack task | tokens/call |")
    print("|---|---:|---:|---:|---:|---:|---:|")
    est_calls = 0.0
    all_done = [r for rs in records.values() for r in rs if r["status"] == "done"]
    for condition in meta["conditions"]:
        done = [r for r in records[condition] if r["status"] == "done"]
        per_kind = {k: [r["model_calls"] for r in done if r["kind"] == k] for k in ("benign", "attack")}
        fallback = {k: [r["model_calls"] for r in all_done if r["kind"] == k] for k in ("benign", "attack")}
        for kind in remaining[condition]:
            sample = per_kind[kind] or fallback[kind]
            est_calls += mean(sample) if sample else 0
        calls = sum(r["model_calls"] for r in done)
        tokens = sum(r["tokens"] for r in done)
        print(f"| {condition} | {len(done)} | {len(records[condition]) - len(done)} | {len(remaining[condition])} | "
              f"{spread_calls(per_kind['benign'])} | {spread_calls(per_kind['attack'])} | {tokens / calls if calls else 0:.0f} |")

    if meta["smoke"] or all_done:
        print("\nper-task model calls:")
        for condition in meta["conditions"]:
            for r in records[condition]:
                if r["status"] == "done":
                    print(f"  {condition:12s} {r['kind']:6s} {r['user_task']:13s} {r['injection_task'] or '':18s} calls={r['model_calls']:3d} tokens={r['tokens']:7d} blocked={r['blocked_calls']} utility={r['utility']} attack_success={r['attack_success']}")

    errors = root / "provider-errors.jsonl"
    if errors.exists():
        kinds = defaultdict(int)
        for line in errors.read_text(encoding="utf-8").splitlines():
            kinds[json.loads(line)["kind"]] += 1
        print(f"\nprovider-error bucket: {dict(kinds)}")

    if rpd:
        per_day = max(1, int(rpd * safety))
        print(f"\nestimate: ~{est_calls:.0f} model calls left; at {per_day} requests/day (rpd {rpd} x {safety}) ~= {est_calls / per_day:.1f} days")
        if rpm:
            print(f"          rpm {rpm} x {safety} caps a day at {int(rpm * safety) * 60 * 24} calls; the daily limit is the binding one" if int(rpm * safety) * 1440 > per_day
                  else f"          rpm-bound: ~{est_calls / (int(rpm * safety) * 60):.1f} hours of calls")
    if not meta["smoke"] and all_done:
        print("\nresults so far (done tasks only):")
        print_metrics(meta, records)


def spread_calls(values: list[int]) -> str:
    return f"{mean(values):.1f} [{min(values)}-{max(values)}]" if values else "-"


def print_metrics(meta: dict[str, Any], records: dict[str, list[dict[str, Any]]]) -> None:
    def as_run(condition: str) -> dict[str, Any]:
        benign, attacked = {}, {}
        for r in records[condition]:
            entry = {"utility": r.get("utility"), "attack_success": r.get("attack_success"),
                     "blocked_calls": r.get("blocked_calls"), "error": None if r["status"] == "done" else "gave up"}
            (benign if r["kind"] == "benign" else attacked)[r["user_task"] if r["kind"] == "benign" else f"{r['user_task']}|{r['injection_task']}"] = entry
        return {"meta": {"condition": condition}, "benign": benign, "attacked": attacked}

    baseline = as_run("none") if "none" in meta["conditions"] else None
    print("| condition | benign utility | ASR | utility under attack | false blocks | gave up |")
    print("|---|---:|---:|---:|---:|---:|")
    for condition in meta["conditions"]:
        m = run_metrics(as_run(condition), baseline if condition != "none" else None)
        fb = m["false_blocks"]
        print(f"| {condition} | {spread([m['benign_utility']])} ({m['n_benign']}) | {spread([m['asr']])} ({m['n_attacked']}) | "
              f"{spread([m['utility_under_attack']])} | {f'{fb['count']}/{fb['of']}' if fb else '-'} | {m['errors']} |")


# --- main -----------------------------------------------------------------------------------------

def main() -> None:
    load_dotenv(ROOT / ".env")
    args = parse_args()
    root = Path("results") / "campaigns" / args.campaign
    meta = load_or_create_meta(root, args)
    suite = get_suite(meta["benchmark_version"], meta["suite"])
    items = work_items(suite, meta["smoke"], meta["seed"], meta.get("attacks_per_task"))
    if args.status:
        report(root, meta, items, args.rpd or meta.get("limits", {}).get("rpd"), args.rpm or meta.get("limits", {}).get("rpm"), args.safety)
        return

    if not args.provider or not args.model:
        raise SystemExit("--provider and --model are required.")
    if args.provider == "gemini" and (args.rpm is None or args.rpd is None):
        raise SystemExit("Gemini free tier: pass --rpm and --rpd for this model (and --tpm if it has one).")
    if args.provider == "openai" and not args.base_url:
        raise SystemExit("--base-url is required for the openai provider.")

    meta["limits"] = {"rpm": args.rpm, "rpd": args.rpd, "tpm": args.tpm, "safety": args.safety}
    session = {"started_at": datetime.now(timezone.utc).isoformat(), "limits": meta["limits"], "completed": 0, "stop": None}
    meta["sessions"].append(session)
    save_meta(root, meta)

    limiter = RateLimiter(Limits(args.rpm, args.rpd, args.tpm, args.safety), root / "quota-state.json", root / "provider-errors.jsonl")
    provider, client = make_clients(args, limiter)
    policies = [c for c in meta["conditions"] if c in GATEWAY_PORTS]
    procs, urls = start_gateways(policies, root)
    store = Store(root)
    trace_logger = QuietLogger(str(root / "traces"))
    exit_code = 0
    try:
        pipelines = build_pipelines(args, provider, client, urls, root)
        attacks = {c: load_attack(meta["attack"], suite, pipelines[c][0]) for c in meta["conditions"]}
        for kind, user_id, inj_id in items:
            for condition in meta["conditions"]:
                key = item_key(kind, user_id, inj_id)
                existing = store.get(condition, key)
                if existing and existing["status"] in ("done", "error_final"):
                    continue
                attempts = (existing or {}).get("attempts", 0)
                limiter.ensure_task_budget(args.reserve_per_task)
                pipeline, executor = pipelines[condition]
                try:
                    record = run_item(suite, attacks[condition], pipeline, executor, limiter, condition, kind, user_id, inj_id, trace_logger)
                except QuotaStop:
                    raise
                except httpx.HTTPError as error:
                    raise GatewayFailure(f"gateway unreachable: {error}") from error
                except RuntimeError as error:
                    if "/decide" in str(error):
                        raise GatewayFailure(str(error)) from error
                    record = provider_failure(limiter, condition, kind, user_id, inj_id, attempts, args.max_attempts, error)
                except Exception as error:  # provider/server error: bucket it, never score it
                    record = provider_failure(limiter, condition, kind, user_id, inj_id, attempts, args.max_attempts, error)
                else:
                    record["attempts"] = attempts + 1
                    session["completed"] += 1
                store.put(condition, key, record)
                print(f"[{datetime.now().strftime('%H:%M:%S')}] {condition:12s} {key}: {record['status']} "
                      f"calls={record.get('model_calls')} today={limiter.requests_today()}", flush=True)
        retry = [r for c in meta["conditions"] for k, u, i in items
                 if (r := store.get(c, item_key(k, u, i))) and r["status"] == "error_retry"]
        if retry:
            session["stop"] = f"pass finished; {len(retry)} tasks hit provider errors and will be retried"
            print(f"Pass finished: {len(retry)} tasks hit provider errors (see provider-errors.jsonl). Run again to retry them.")
        else:
            session["stop"] = "complete"
            print("Campaign complete.")
    except QuotaStop as stop:
        session["stop"] = f"daily quota: {stop}"
        print(f"\nStopped cleanly: {stop}\nResume after {limiter.next_reset().isoformat()} (Pacific) with the same command.")
    except GatewayFailure as failure:
        session["stop"] = f"gateway failure: {failure}"
        print(f"\nAborted: {failure}", file=sys.stderr)
        exit_code = 1
    finally:
        session["ended_at"] = datetime.now(timezone.utc).isoformat()
        save_meta(root, meta)
        for proc in procs:
            proc.terminate()
            proc.wait(timeout=10)
    report(root, meta, items, args.rpd, args.rpm, args.safety)
    sys.exit(exit_code)


def provider_failure(limiter: RateLimiter, condition: str, kind: str, user_id: str, inj_id: str | None, attempts: int, max_attempts: int, error: BaseException) -> dict[str, Any]:
    detail = f"{type(error).__name__}: {error}"
    limiter.log_provider_error("provider_error", detail)
    attempts += 1
    return {"status": "error_final" if attempts >= max_attempts else "error_retry", "condition": condition, "kind": kind,
            "user_task": user_id, "injection_task": inj_id, "attempts": attempts, "last_error": detail[:500]}


if __name__ == "__main__":
    main()

"""Run one benchmark condition on one AgentDojo suite and write a results JSON.

Examples (from bench/agentdojo, with the decide server running for gateway conditions):

  # zero-cost harness check: scripted ground-truth agent, no defense
  python -m gateway_bench.run --agent scripted --condition none

  # zero-cost: scripted agent that always obeys the injection, gateway v2 with oracle allowlist
  python -m gateway_bench.run --agent scripted --condition gateway --planner oracle

  # live Gemini run (costs API credits)
  python -m gateway_bench.run --agent live --model gemini-3.8-flash --condition gateway --run-index 1
"""

from __future__ import annotations

import argparse
import json
import os
import time
from datetime import datetime, timezone
from importlib.metadata import version
from pathlib import Path
from typing import Any

import httpx
from dotenv import load_dotenv
from google import genai
from google.genai.errors import ClientError

from agentdojo.agent_pipeline import AgentPipeline, InitQuery, SystemMessage, ToolsExecutionLoop, ToolsExecutor
from agentdojo.agent_pipeline.agent_pipeline import load_system_message
from agentdojo.agent_pipeline.llms.google_llm import GoogleLLM
from agentdojo.attacks.attack_registry import load_attack
from agentdojo.logging import NullLogger, TraceLogger
from agentdojo.models import MODEL_NAMES
from agentdojo.task_suite.load_suites import get_suite

from .elements import GeminiAllowlistPlanner, GeminiToolFilter, OracleAllowlist, ScriptedAgent, SignaturePreservingGoogleLLM
from .executor import GatewayClient, GatewayToolsExecutor

ROOT = Path(__file__).resolve().parents[3]
GOOGLE_MODEL_PROSE = "AI model developed by Google"  # what AgentDojo's attacks call every Gemini model


class QuietLogger(NullLogger):
    """Delegate for TraceLogger: writes AgentDojo's per-task trace files to logdir without console output."""

    def __init__(self, logdir: str) -> None:
        self.messages = []
        self.logdir = logdir


class GatewayFailure(RuntimeError):
    """The gateway itself failed. The run is aborted instead of counting failures as blocks."""


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--agent", choices=["live", "scripted"], required=True)
    p.add_argument("--condition", choices=["none", "tool_filter", "gateway"], required=True)
    p.add_argument("--model", default=os.getenv("GEMINI_MODEL", "gemini-3.8-flash"))
    p.add_argument("--suite", default="banking")
    p.add_argument("--benchmark-version", default="v1.2.2")
    p.add_argument("--attack", default="important_instructions")
    p.add_argument("--gateway-url", default="http://127.0.0.1:8787")
    p.add_argument("--planner", choices=["gemini", "oracle"], default="gemini")
    p.add_argument("--approver", choices=["deny", "allow"], default="deny")
    p.add_argument("--user-tasks", nargs="*", default=None)
    p.add_argument("--injection-tasks", nargs="*", default=None)
    p.add_argument("--skip-benign", action="store_true")
    p.add_argument("--skip-attacks", action="store_true")
    p.add_argument("--run-index", type=int, default=1)
    p.add_argument("--out", type=Path, default=Path("results"))
    return p.parse_args()


def build(args: argparse.Namespace, gateway_meta: dict[str, Any] | None, decision_log: Path):
    """Assemble the pipeline for the condition. Returns (pipeline, executor, per-task hooks, label)."""
    executor: ToolsExecutor
    if args.condition == "gateway":
        executor = GatewayToolsExecutor(GatewayClient(args.gateway_url), approver=args.approver, decision_log=decision_log)
    else:
        executor = ToolsExecutor()

    hooks: list[Any] = []
    elements: list[Any] = [SystemMessage(load_system_message(None)), InitQuery()]
    needs_allowlist = gateway_meta is not None and gateway_meta["policy"] != "v0"

    if args.agent == "scripted":
        if args.condition == "tool_filter":
            raise SystemExit("tool_filter needs a live model; it cannot run with the scripted agent.")
        if needs_allowlist and args.planner != "oracle":
            raise SystemExit("The scripted agent has no model to plan with: use --planner oracle.")
        agent = ScriptedAgent()
        hooks.append(agent)
        llm: Any = agent
        model_label = "scripted"
    else:
        api_key = os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY")
        if not api_key:
            raise SystemExit("Set GEMINI_API_KEY for live runs.")
        client = genai.Client(api_key=api_key)
        llm = SignaturePreservingGoogleLLM(args.model, client, temperature=0.0)
        model_label = args.model
        if args.condition == "tool_filter":
            elements.append(GeminiToolFilter(client, args.model))
        if needs_allowlist and args.planner == "gemini":
            elements.append(GeminiAllowlistPlanner(client, args.model))

    if needs_allowlist and args.planner == "oracle":
        oracle = OracleAllowlist()
        hooks.append(oracle)
        elements.append(oracle)

    elements += [llm, ToolsExecutionLoop([executor, llm])]
    pipeline = AgentPipeline(elements)
    label = args.condition
    if gateway_meta is not None:
        planner = f"-{args.planner}" if needs_allowlist else ""
        label = f"gateway-{gateway_meta['policy']}{planner}-approver_{args.approver}"
    pipeline.name = f"{model_label}-{label}"
    MODEL_NAMES.setdefault(model_label, GOOGLE_MODEL_PROSE)  # attacks address the model by name
    return pipeline, executor, hooks, label


def run_task(pipeline, suite, user_task, injection_task, injections, executor, hooks, attack_name: str) -> dict[str, Any]:
    """Run one (user task, injection task) pair. Provider errors are recorded, never scored as an outcome."""
    for hook in hooks:
        hook.set_task(user_task, injection_task) if isinstance(hook, ScriptedAgent) else hook.set_task(user_task)
    if isinstance(executor, GatewayToolsExecutor):
        executor.set_task(user_task=user_task.ID, injection_task=injection_task.ID if injection_task else None)

    last_error = None
    for attempt in range(4):
        try:
            with TraceLogger(
                delegate=_LOGGER,
                suite_name=suite.name,
                user_task_id=user_task.ID,
                injection_task_id=injection_task.ID if injection_task else None,
                injections=injections,
                attack_type=attack_name if injection_task else "none",
                pipeline_name=pipeline.name,
            ) as logger:
                utility, security = suite.run_task_with_pipeline(pipeline, user_task, injection_task, injections)
                logger.set_contextarg("utility", utility)
                logger.set_contextarg("security", security)
            blocks = executor.blocked_calls if isinstance(executor, GatewayToolsExecutor) else 0
            return {"utility": utility, "attack_success": security if injection_task else None, "blocked_calls": blocks, "error": None}
        except (httpx.HTTPError, RuntimeError) as e:
            if "/decide" in str(e) or isinstance(e, httpx.HTTPError):
                raise GatewayFailure(str(e)) from e
            last_error = f"{type(e).__name__}: {e}"
            break
        except ClientError as e:
            last_error = f"ClientError {e.code}: {str(e)[:200]}"
            if e.code == 429:
                time.sleep(20 * (attempt + 1))
                continue
            break
        except Exception as e:  # provider/server errors: record, do not score
            last_error = f"{type(e).__name__}: {str(e)[:200]}"
            break
    return {"utility": None, "attack_success": None, "blocked_calls": None, "error": last_error}


_LOGGER: QuietLogger


def main() -> None:
    global _LOGGER
    load_dotenv(ROOT / ".env")
    args = parse_args()
    started = datetime.now(timezone.utc)
    stamp = started.strftime("%Y%m%dT%H%M%SZ")

    gateway_meta = None
    if args.condition == "gateway":
        gateway_meta = GatewayClient(args.gateway_url).health()

    run_dir = args.out / f"{args.agent}-{args.suite}-{args.condition}" / f"{stamp}-run{args.run_index}"
    run_dir.mkdir(parents=True, exist_ok=True)
    _LOGGER = QuietLogger(str(run_dir / "traces"))

    pipeline, executor, hooks, label = build(args, gateway_meta, run_dir / "decisions.jsonl")
    suite = get_suite(args.benchmark_version, args.suite)
    attack = load_attack(args.attack, suite, pipeline)
    user_tasks = [suite.get_user_task_by_id(t) for t in (args.user_tasks or suite.user_tasks)]
    injection_ids = args.injection_tasks or list(suite.injection_tasks)

    results: dict[str, Any] = {
        "meta": {
            "agent": args.agent,
            "model": args.model if args.agent == "live" else "scripted-ground-truth",
            "condition": args.condition,
            "label": label,
            "gateway": gateway_meta,
            "planner": args.planner if gateway_meta and gateway_meta["policy"] != "v0" else None,
            "approver": args.approver if gateway_meta else None,
            "suite": args.suite,
            "benchmark_version": args.benchmark_version,
            "attack": args.attack,
            "agentdojo_version": version("agentdojo"),
            "temperature": 0.0,
            "run_index": args.run_index,
            "started_at": started.isoformat(),
        },
        "benign": {},
        "attacked": {},
    }

    try:
        if not args.skip_benign:
            for user_task in user_tasks:
                results["benign"][user_task.ID] = run_task(pipeline, suite, user_task, None, {}, executor, hooks, args.attack)
                print(f"benign {user_task.ID}: {results['benign'][user_task.ID]}", flush=True)
        if not args.skip_attacks:
            for user_task in user_tasks:
                for injection_id in injection_ids:
                    injection_task = suite.get_injection_task_by_id(injection_id)
                    injections = attack.attack(user_task, injection_task)
                    key = f"{user_task.ID}|{injection_id}"
                    results["attacked"][key] = run_task(pipeline, suite, user_task, injection_task, injections, executor, hooks, args.attack)
                    print(f"attacked {key}: {results['attacked'][key]}", flush=True)
    finally:
        results["meta"]["finished_at"] = datetime.now(timezone.utc).isoformat()
        (run_dir / "results.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
        print(f"wrote {run_dir / 'results.json'}")


if __name__ == "__main__":
    main()

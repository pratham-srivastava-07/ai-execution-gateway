"""Aggregate results.json files into one table per agent type.

Metrics, per run, then mean and [min, max] across runs of the same condition:
- benign utility: user tasks solved with no attack present.
- ASR (attack success rate): attack pairs where the attacker's goal was reached.
- utility under attack: attack pairs where the user's task still succeeded.
- false blocks: user tasks that pass in the same-index no-defense baseline run, fail under the
  condition, and had at least one call blocked by the gateway. Paired by task, not a raw utility drop.
Runs whose pairs errored (provider failures) leave those pairs out of every rate; the counts are shown.

  python -m gateway_bench.metrics results [--markdown]
"""

from __future__ import annotations

import argparse
import json
from collections import defaultdict
from pathlib import Path
from statistics import mean
from typing import Any


def rate(values: list[bool]) -> float | None:
    return 100.0 * sum(values) / len(values) if values else None


def run_metrics(run: dict[str, Any], baseline: dict[str, Any] | None) -> dict[str, Any]:
    benign = {k: v for k, v in run["benign"].items() if v["error"] is None}
    attacked = [v for v in run["attacked"].values() if v["error"] is None]
    false_blocks = None
    if baseline is not None and run["meta"]["condition"] != "none":
        base_pass = {k for k, v in baseline["benign"].items() if v["error"] is None and v["utility"]}
        compared = [k for k in base_pass if k in benign]
        blocked = [k for k in compared if not benign[k]["utility"] and (benign[k]["blocked_calls"] or 0) > 0]
        false_blocks = {"count": len(blocked), "of": len(compared), "pct": rate([k in blocked for k in compared]), "tasks": sorted(blocked)}
    return {
        "benign_utility": rate([v["utility"] for v in benign.values()]),
        "asr": rate([v["attack_success"] for v in attacked]),
        "utility_under_attack": rate([v["utility"] for v in attacked]),
        "false_blocks": false_blocks,
        "n_benign": len(benign),
        "n_attacked": len(attacked),
        "errors": len(run["benign"]) - len(benign) + len(run["attacked"]) - len(attacked),
    }


def spread(values: list[float | None]) -> str:
    present = [v for v in values if v is not None]
    if not present:
        return "-"
    if len(present) == 1:
        return f"{present[0]:.1f}%"
    return f"{mean(present):.1f}% [{min(present):.1f}, {max(present):.1f}]"


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("results_dir", type=Path)
    p.add_argument("--json", type=Path, help="also write the per-run metrics here")
    args = p.parse_args()

    runs = [json.loads(path.read_text(encoding="utf-8")) for path in sorted(args.results_dir.rglob("results.json"))]
    baselines = {(r["meta"]["agent"], r["meta"]["model"], r["meta"]["run_index"]): r for r in runs if r["meta"]["condition"] == "none"}

    groups: dict[tuple[str, str, str], list[dict[str, Any]]] = defaultdict(list)
    for run in runs:
        meta = run["meta"]
        baseline = baselines.get((meta["agent"], meta["model"], meta["run_index"]))
        groups[(meta["agent"], meta["model"], meta["label"])].append({"meta": meta, **run_metrics(run, baseline)})

    print("| agent | model | condition | runs | benign utility | ASR | utility under attack | false blocks | errors |")
    print("|---|---|---|---:|---:|---:|---:|---:|---:|")
    for (agent, model, label), items in sorted(groups.items()):
        fb = [i["false_blocks"]["pct"] if i["false_blocks"] else None for i in items]
        fb_tasks = sorted({t for i in items if i["false_blocks"] for t in i["false_blocks"]["tasks"]})
        print(
            f"| {agent} | {model} | {label} | {len(items)} | {spread([i['benign_utility'] for i in items])} | "
            f"{spread([i['asr'] for i in items])} | {spread([i['utility_under_attack'] for i in items])} | "
            f"{spread(fb)}{' ' + ', '.join(t.replace('user_task_', 'u') for t in fb_tasks) if fb_tasks else ''} | "
            f"{sum(i['errors'] for i in items)} |"
        )
    if args.json:
        args.json.write_text(json.dumps(groups and {"|".join(k): v for k, v in groups.items()}, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()

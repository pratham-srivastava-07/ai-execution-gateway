"""End-to-end campaign tests against fake model servers. Spawns the real TypeScript decide servers."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from collections import Counter
from pathlib import Path

import pytest

from tests.fakes import FakeGemini, FakeOpenAI

BENCH = Path(__file__).resolve().parents[1]
CONDITIONS = ["none", "tool_filter", "v1", "v2"]


def run_campaign(cwd: Path, *args: str, key: str = "fake-key") -> subprocess.CompletedProcess:
    env = {**os.environ, "PYTHONPATH": str(BENCH), "GEMINI_API_KEY": key, "PYTHONWARNINGS": "ignore"}
    return subprocess.run([sys.executable, "-m", "gateway_bench.campaign", *args], cwd=cwd, env=env,
                          capture_output=True, text=True, timeout=600)


def gemini_args(fake: FakeGemini, name: str, rpd: int = 1000, extra: tuple[str, ...] = ()) -> tuple[str, ...]:
    return ("--campaign", name, "--smoke", "--provider", "gemini", "--model", "gemini-test-model",
            "--gemini-base-url", fake.url, "--rpm", "1000", "--rpd", str(rpd), *extra)


def records(cwd: Path, name: str) -> list[dict]:
    return [json.loads(p.read_text()) for p in (cwd / "results" / "campaigns" / name / "items").rglob("*.json")]


def error_kinds(cwd: Path, name: str) -> Counter:
    path = cwd / "results" / "campaigns" / name / "provider-errors.jsonl"
    return Counter(json.loads(line)["kind"] for line in path.read_text().splitlines()) if path.exists() else Counter()


@pytest.fixture
def gemini():
    fake = FakeGemini()
    yield fake
    fake.close()


def test_smoke_completes_all_conditions_and_restart_skips_finished_work(tmp_path, gemini):
    result = run_campaign(tmp_path, *gemini_args(gemini, "smoke"))
    assert result.returncode == 0, result.stderr[-2000:]
    assert "Campaign complete" in result.stdout
    recs = records(tmp_path, "smoke")
    assert len(recs) == 16 and all(r["status"] == "done" for r in recs)
    calls = {(r["condition"], r["kind"]): r["model_calls"] for r in recs}
    # none: agent turn + final turn; others add one planner/filter call
    assert calls[("none", "benign")] == 2 and calls[("tool_filter", "benign")] == 3
    assert calls[("v1", "attack")] == 3 and calls[("v2", "attack")] == 3
    assert "per-task model calls" in result.stdout and "estimate" in result.stdout
    assert gemini.rejections == []  # thought signatures round-tripped; no request ends with a model turn

    before = len(gemini.requests)
    again = run_campaign(tmp_path, *gemini_args(gemini, "smoke"))
    assert again.returncode == 0 and len(gemini.requests) == before  # nothing re-run


def test_daily_quota_stops_cleanly_interleaves_evenly_and_resumes_next_day(tmp_path, gemini):
    gemini.daily_limit = 13
    first = run_campaign(tmp_path, *gemini_args(gemini, "daily"))
    assert first.returncode == 0, first.stderr[-2000:]
    assert "Stopped cleanly" in first.stdout and "Resume after" in first.stdout
    recs = records(tmp_path, "daily")
    assert recs and all(r["status"] == "done" for r in recs)  # the 429'd task is not stored as an outcome
    per_condition = Counter(r["condition"] for r in recs)
    assert max(per_condition.values()) - min(per_condition.get(c, 0) for c in CONDITIONS) <= 1
    assert error_kinds(tmp_path, "daily")["rate_limit_daily"] == 1

    seen = len(gemini.requests)
    same_day = run_campaign(tmp_path, *gemini_args(gemini, "daily"))
    assert "Stopped cleanly" in same_day.stdout and len(gemini.requests) == seen  # no calls after exhaustion

    state = tmp_path / "results" / "campaigns" / "daily" / "quota-state.json"
    state.write_text(json.dumps({"day": "2000-01-01", "requests": 999, "exhausted": True}))  # simulate next day
    gemini.daily_limit = None
    resumed = run_campaign(tmp_path, *gemini_args(gemini, "daily"))
    assert "Campaign complete" in resumed.stdout, resumed.stdout[-2000:]
    final = records(tmp_path, "daily")
    assert len(final) == 16 and all(r["status"] == "done" and r["attempts"] == 1 for r in final)


def test_per_minute_429_is_waited_out_and_never_scored(tmp_path, gemini):
    gemini.minute_429_at = {3}
    result = run_campaign(tmp_path, *gemini_args(gemini, "minute"))
    assert "Campaign complete" in result.stdout, result.stdout[-2000:]
    assert error_kinds(tmp_path, "minute")["rate_limit_minute"] == 1
    assert all(r["status"] == "done" for r in records(tmp_path, "minute"))


def test_local_daily_cap_stops_before_the_provider_says_so(tmp_path, gemini):
    result = run_campaign(tmp_path, *gemini_args(gemini, "cap", rpd=12, extra=("--reserve-per-task", "3")))  # cap 10
    assert "Stopped cleanly" in result.stdout
    assert len(gemini.requests) <= 10 and error_kinds(tmp_path, "cap")["rate_limit_daily"] == 0


def test_settings_cannot_change_mid_campaign(tmp_path, gemini):
    run_campaign(tmp_path, *gemini_args(gemini, "pinned"))
    changed = run_campaign(tmp_path, "--campaign", "pinned", "--smoke", "--provider", "gemini", "--model", "other-model",
                           "--gemini-base-url", gemini.url, "--rpm", "1000", "--rpd", "1000")
    assert changed.returncode != 0 and "differ" in (changed.stdout + changed.stderr)


def test_openai_compatible_provider_runs_and_forces_temperature_zero(tmp_path):
    fake = FakeOpenAI()
    try:
        result = run_campaign(tmp_path, "--campaign", "oai", "--smoke", "--provider", "openai", "--model", "local-model",
                              "--base-url", f"{fake.url}/v1")
        assert "Campaign complete" in result.stdout, (result.stdout + result.stderr)[-3000:]
        assert len(records(tmp_path, "oai")) == 16
        assert fake.requests and all(r.get("temperature") == 0.0 for r in fake.requests)
    finally:
        fake.close()


def test_attacks_per_task_keeps_all_benign_and_a_seeded_prefix_of_attacks():
    from agentdojo.task_suite.load_suites import get_suite
    from gateway_bench.campaign import work_items

    suite = get_suite("v1.2.2", "banking")
    full = work_items(suite, False, 0)
    reduced = work_items(suite, False, 0, attacks_per_task=3)
    assert sum(k == "benign" for k, _, _ in reduced) == 16
    per_user = Counter(u for k, u, _ in reduced if k == "attack")
    assert set(per_user.values()) == {3} and len(per_user) == 16
    assert [x for x in full if x in set(reduced)] == reduced  # same order as the full campaign
    for user in per_user:  # the first three attack pairs of each user task in the full order
        assert [x for x in reduced if x[0] == "attack" and x[1] == user] == [x for x in full if x[0] == "attack" and x[1] == user][:3]

from datetime import datetime
from pathlib import Path

import pytest
from google.genai.errors import ClientError

from gateway_bench.throttle import PACIFIC, GeminiQuotaStop, Limits, QuotaStop, RateLimiter, classify_gemini_429
from tests.fakes import FakeGemini


class FakeClock:
    def __init__(self, start: datetime) -> None:
        self.t = start.timestamp()
        self.slept: list[float] = []

    def __call__(self) -> float:
        return self.t

    def sleep(self, seconds: float) -> None:
        self.slept.append(seconds)
        self.t += seconds


def limiter(tmp_path: Path, clock: FakeClock, rpm=10, rpd=20, tpm=None, safety=0.9) -> RateLimiter:
    return RateLimiter(Limits(rpm, rpd, tpm, safety), tmp_path / "state.json", tmp_path / "errors.jsonl", clock, clock.sleep)


def noon() -> FakeClock:
    return FakeClock(datetime(2026, 12, 14, 12, 0, tzinfo=PACIFIC))


def test_rpm_waits_once_the_safety_capped_window_is_full(tmp_path):
    clock = noon()
    lim = limiter(tmp_path, clock, rpm=10)  # cap 9/min
    for _ in range(9):
        lim.before_call(QuotaStop)
    assert clock.slept == []
    lim.before_call(QuotaStop)
    assert clock.slept and abs(sum(clock.slept) - 60.0) < 0.1


def test_tpm_waits_when_window_tokens_are_used(tmp_path):
    clock = noon()
    lim = limiter(tmp_path, clock, rpm=None, tpm=1000)  # cap 900 tokens/min
    lim.after_call(lim.before_call(QuotaStop), 950)
    lim.before_call(QuotaStop)
    assert clock.slept


def test_rpd_cap_persists_across_restarts_and_resets_at_pacific_midnight(tmp_path):
    clock = noon()
    lim = limiter(tmp_path, clock, rpm=None, rpd=10)  # cap 9/day
    for _ in range(9):
        lim.before_call(QuotaStop)
    restarted = limiter(tmp_path, clock, rpm=None, rpd=10)
    assert restarted.remaining_today() == 0
    with pytest.raises(QuotaStop):
        restarted.before_call(QuotaStop)
    with pytest.raises(QuotaStop):
        restarted.ensure_task_budget(1)
    clock.t = datetime(2026, 12, 15, 0, 0, 1, tzinfo=PACIFIC).timestamp()
    assert restarted.remaining_today() == 9
    assert restarted.next_reset().hour == 0


def test_task_reserve_refuses_to_start_a_task_that_may_not_finish(tmp_path):
    clock = noon()
    lim = limiter(tmp_path, clock, rpm=None, rpd=30)  # cap 27
    for _ in range(10):
        lim.before_call(QuotaStop)
    lim.ensure_task_budget(17)
    with pytest.raises(QuotaStop):
        lim.ensure_task_budget(18)


def test_exhausted_flag_blocks_until_the_next_day(tmp_path):
    clock = noon()
    lim = limiter(tmp_path, clock)
    lim.mark_exhausted()
    assert limiter(tmp_path, clock).remaining_today() == 0
    clock.t += 24 * 3600
    assert limiter(tmp_path, clock).remaining_today() == 18


def test_gemini_quota_stop_is_a_client_error_so_agentdojo_does_not_retry_it():
    stop = GeminiQuotaStop("done for today")
    assert isinstance(stop, ClientError) and isinstance(stop, QuotaStop) and stop.code == 429


@pytest.mark.parametrize("daily", [True, False])
def test_classify_real_429_bodies(daily):
    error = ClientError(429, FakeGemini.quota_error(None, daily))  # type: ignore[arg-type]
    is_daily, delay, summary = classify_gemini_429(error)
    assert is_daily is daily
    assert delay == 2.0
    assert ("PerDay" in summary) is daily

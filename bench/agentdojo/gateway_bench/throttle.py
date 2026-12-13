"""Client-side rate limiting for free-tier model APIs, plus throttled client proxies.

- RPM / TPM: sliding 60-second window; calls sleep until they fit.
- RPD: counted per Pacific-time day (Gemini daily quotas reset at midnight Pacific) and persisted,
  so a restarted campaign knows what it already used today.
- Limits are multiplied by a safety factor (default 0.9) so we stay under them, not at them.
- Every 429 goes to the provider-error log. A per-minute 429 is waited out and retried inside the
  proxy; a daily 429 (or the local daily cap) raises QuotaStop so the campaign stops cleanly.
  Neither is ever recorded as a task outcome.
"""

from __future__ import annotations

import json
import math
import re
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from zoneinfo import ZoneInfo

import openai
from google.genai.errors import ClientError

PACIFIC = ZoneInfo("America/Los_Angeles")
MAX_MINUTE_RETRIES = 6


class QuotaStop(Exception):
    """The daily request budget is used up. The campaign must stop and resume after the reset."""


class GeminiQuotaStop(QuotaStop, ClientError):
    """QuotaStop that is also a ClientError, so AgentDojo's tenacity retry (which skips ClientError) does not retry it."""

    def __init__(self, message: str) -> None:
        ClientError.__init__(self, 429, {"error": {"code": 429, "message": message, "status": "RESOURCE_EXHAUSTED"}})
        self.stop_message = message


@dataclass(frozen=True)
class Limits:
    rpm: int | None
    rpd: int | None
    tpm: int | None
    safety: float = 0.9

    def cap(self, value: int | None) -> int | None:
        return None if value is None else max(1, math.floor(value * self.safety))


class RateLimiter:
    def __init__(
        self,
        limits: Limits,
        state_path: Path,
        error_log: Path,
        clock: Callable[[], float] = time.time,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.limits = limits
        self.state_path = state_path
        self.error_log = error_log
        self.clock = clock
        self.sleep = sleep
        self.window: deque[list[float]] = deque()  # [timestamp, tokens]
        self.state = self._load()
        self.task_calls = 0
        self.task_tokens = 0
        self.context: dict[str, Any] = {}

    # --- persistence -------------------------------------------------------------------------
    def _load(self) -> dict[str, Any]:
        if self.state_path.exists():
            return json.loads(self.state_path.read_text(encoding="utf-8"))
        return {"day": None, "requests": 0, "exhausted": False}

    def _save(self) -> None:
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.state), encoding="utf-8")
        tmp.replace(self.state_path)

    def pacific_day(self) -> str:
        return datetime.fromtimestamp(self.clock(), PACIFIC).strftime("%Y-%m-%d")

    def _roll(self) -> None:
        today = self.pacific_day()
        if self.state["day"] != today:
            self.state = {"day": today, "requests": 0, "exhausted": False}
            self._save()

    def next_reset(self) -> datetime:
        now = datetime.fromtimestamp(self.clock(), PACIFIC)
        return (now + timedelta(days=1)).replace(hour=0, minute=0, second=5, microsecond=0)

    # --- budget ----------------------------------------------------------------------------
    def requests_today(self) -> int:
        self._roll()
        return int(self.state["requests"])

    def remaining_today(self) -> int | None:
        cap = self.limits.cap(self.limits.rpd)
        if cap is None:
            return None
        self._roll()
        return 0 if self.state["exhausted"] else max(0, cap - int(self.state["requests"]))

    def ensure_task_budget(self, reserve: int) -> None:
        """Refuse to start a task that might not finish within today's remaining budget."""
        remaining = self.remaining_today()
        if remaining is not None and remaining < reserve:
            raise QuotaStop(f"{remaining} requests left today, a task may need {reserve}.")

    def mark_exhausted(self) -> None:
        self._roll()
        self.state["exhausted"] = True
        self._save()

    def start_task(self, **context: Any) -> None:
        self.task_calls = 0
        self.task_tokens = 0
        self.context = context

    # --- per call ----------------------------------------------------------------------------
    def _prune(self, now: float) -> None:
        while self.window and now - self.window[0][0] >= 60.0:
            self.window.popleft()

    def before_call(self, stop: Callable[[str], Exception]) -> list[float]:
        """Wait until one more call fits the minute limits; count it against the day. Raise stop() when the day is used up."""
        remaining = self.remaining_today()
        if remaining is not None and remaining <= 0:
            raise stop("Local daily request cap reached.")
        rpm, tpm = self.limits.cap(self.limits.rpm), self.limits.cap(self.limits.tpm)
        while True:
            now = self.clock()
            self._prune(now)
            over_rpm = rpm is not None and len(self.window) >= rpm
            over_tpm = tpm is not None and sum(t for _, t in self.window) >= tpm
            if not (over_rpm or over_tpm):
                break
            self.sleep(max(0.05, 60.0 - (now - self.window[0][0])))
        entry = [self.clock(), 0.0]
        self.window.append(entry)
        self.state["requests"] = int(self.state["requests"]) + 1
        self._save()
        self.task_calls += 1
        return entry

    def after_call(self, entry: list[float], tokens: int) -> None:
        entry[1] = float(tokens)
        self.task_tokens += tokens

    def log_provider_error(self, kind: str, detail: str) -> None:
        line = {"at": datetime.fromtimestamp(self.clock(), PACIFIC).isoformat(), "kind": kind, **self.context, "detail": detail[:500]}
        with self.error_log.open("a", encoding="utf-8") as f:
            f.write(json.dumps(line) + "\n")


# --- 429 classification ------------------------------------------------------------------------

def classify_gemini_429(error: ClientError) -> tuple[bool, float, str]:
    """Return (is_daily, retry_after_seconds, summary) from the 429 body (google.rpc QuotaFailure / RetryInfo)."""
    body = json.dumps(error.details) if error.details is not None else str(error)
    quota_ids = re.findall(r'"quotaId":\s*"([^"]+)"', body)
    quota_values = re.findall(r'"quotaValue":\s*"?(\d+)', body)
    delay_match = re.search(r'"retryDelay":\s*"(\d+(?:\.\d+)?)s"', body)
    daily = any("PerDay" in q for q in quota_ids)
    delay = float(delay_match.group(1)) + 1.0 if delay_match else 60.0
    summary = f"quotaIds={quota_ids} quotaValues={quota_values} retryDelay={delay_match.group(1) if delay_match else None}"
    return daily, delay, summary


def _usage_tokens_gemini(response: Any) -> int:
    usage = getattr(response, "usage_metadata", None)
    return int(getattr(usage, "total_token_count", 0) or 0) if usage else 0


class _GeminiModels:
    def __init__(self, inner: Any, limiter: RateLimiter) -> None:
        self.inner, self.limiter = inner, limiter

    def generate_content(self, **kwargs: Any) -> Any:
        for _ in range(MAX_MINUTE_RETRIES):
            entry = self.limiter.before_call(GeminiQuotaStop)
            try:
                response = self.inner.generate_content(**kwargs)
            except ClientError as error:
                if error.code != 429:
                    raise
                daily, delay, summary = classify_gemini_429(error)
                self.limiter.log_provider_error("rate_limit_daily" if daily else "rate_limit_minute", summary)
                if daily:
                    self.limiter.mark_exhausted()
                    raise GeminiQuotaStop(f"Provider daily quota reached ({summary}).") from error
                self.limiter.sleep(delay)
                continue
            self.limiter.after_call(entry, _usage_tokens_gemini(response))
            return response
        self.limiter.log_provider_error("rate_limit_persistent", f"{MAX_MINUTE_RETRIES} consecutive per-minute 429s")
        self.limiter.mark_exhausted()
        raise GeminiQuotaStop("Persistent 429s; treating today's quota as used up.")


class ThrottledGemini:
    """Duck-types google.genai.Client for what AgentDojo and our elements use: client.models.generate_content."""

    def __init__(self, client: Any, limiter: RateLimiter) -> None:
        self._client = client  # keep the client alive: genai.Client closes its HTTP pool when collected
        self.models = _GeminiModels(client.models, limiter)


class _OpenAICompletions:
    def __init__(self, inner: Any, limiter: RateLimiter, temperature: float | None) -> None:
        self.inner, self.limiter, self.temperature = inner, limiter, temperature

    def create(self, **kwargs: Any) -> Any:
        # AgentDojo 0.1.35 sends `temperature or NOT_GIVEN`, which drops 0.0. Restore the configured value.
        if self.temperature is not None and kwargs.get("temperature", openai.NOT_GIVEN) is openai.NOT_GIVEN:
            kwargs["temperature"] = self.temperature
        for _ in range(MAX_MINUTE_RETRIES):
            entry = self.limiter.before_call(QuotaStop)
            try:
                response = self.inner.create(**kwargs)
            except openai.RateLimitError as error:
                self.limiter.log_provider_error("rate_limit", str(error))
                retry_after = error.response.headers.get("retry-after") if error.response is not None else None
                self.limiter.sleep(float(retry_after) + 1.0 if retry_after and retry_after.replace(".", "").isdigit() else 60.0)
                continue
            usage = getattr(response, "usage", None)
            self.limiter.after_call(entry, int(getattr(usage, "total_tokens", 0) or 0) if usage else 0)
            return response
        self.limiter.mark_exhausted()
        raise QuotaStop("Persistent 429s from the OpenAI-compatible server.")


class ThrottledOpenAI:
    """Duck-types openai.OpenAI for what AgentDojo uses: client.chat.completions.create."""

    def __init__(self, client: Any, limiter: RateLimiter, temperature: float | None = 0.0) -> None:
        self._client = client  # keep the client (and its HTTP pool) alive
        self.chat = SimpleNamespace(completions=_OpenAICompletions(client.chat.completions, limiter, temperature))

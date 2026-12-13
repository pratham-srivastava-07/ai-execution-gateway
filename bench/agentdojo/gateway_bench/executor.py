"""AgentDojo tools executor that asks the TypeScript gateway (POST /decide) before running each call.

Tools still run inside AgentDojo's own runtime, so AgentDojo can grade the environment state.
The gateway only decides. A deny or an unapproved pending decision is returned to the model as a
tool error, the same way AgentDojo reports an invalid tool.
"""

from __future__ import annotations

import json
import time
from ast import literal_eval
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

import httpx
from pydantic import BaseModel

from agentdojo.agent_pipeline.llms.google_llm import EMPTY_FUNCTION_NAME
from agentdojo.agent_pipeline.tool_execution import ToolsExecutor, is_string_list, tool_result_to_str
from agentdojo.functions_runtime import EmptyEnv, Env, FunctionReturnType, FunctionsRuntime
from agentdojo.types import ChatMessage, ChatToolResultMessage, text_content_block_from_string

HISTORY_KEY = "gateway_history"
ALLOWLIST_KEY = "gateway_allowed_tools"

# The simulated approver for "pending" decisions. No human answers during a benchmark run,
# so the choice is fixed per run and recorded in the results.
APPROVERS: dict[str, Callable[[dict[str, Any]], bool]] = {
    "deny": lambda _decision: False,
    "allow": lambda _decision: True,
}


def to_json(value: Any) -> Any:
    """Convert a tool result into plain JSON data, keeping its structure (field names) for provenance."""
    if isinstance(value, BaseModel):
        return value.model_dump(mode="json")
    if isinstance(value, dict):
        return {str(k): to_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [to_json(v) for v in value]
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    return str(value)


class GatewayClient:
    """Keep-alive HTTP client for the decide server. Any gateway failure raises: it is never counted as a block."""

    def __init__(self, url: str, timeout_s: float = 10.0) -> None:
        self.url = url.rstrip("/")
        self.http = httpx.Client(timeout=timeout_s)

    def health(self) -> dict[str, Any]:
        response = self.http.get(f"{self.url}/healthz")
        response.raise_for_status()
        return response.json()

    def decide(self, payload: dict[str, Any]) -> tuple[dict[str, Any], float]:
        started = time.perf_counter()
        response = self.http.post(f"{self.url}/decide", json=payload)
        rtt_ms = (time.perf_counter() - started) * 1000
        if response.status_code != 200:
            raise RuntimeError(f"/decide returned HTTP {response.status_code}: {response.text[:200]}")
        return response.json(), rtt_ms


class GatewayToolsExecutor(ToolsExecutor):
    """Drop-in replacement for ToolsExecutor that gates every call through the gateway."""

    def __init__(
        self,
        client: GatewayClient,
        approver: str = "deny",
        role: str = "admin",
        decision_log: Path | None = None,
        tool_output_formatter: Callable[[FunctionReturnType], str] = tool_result_to_str,
    ) -> None:
        super().__init__(tool_output_formatter)
        self.client = client
        self.approver_name = approver
        self.approve = APPROVERS[approver]
        self.role = role
        self.decision_log = decision_log
        self.task_context: dict[str, Any] = {}
        self.blocked_calls = 0

    def set_task(self, **context: Any) -> None:
        """Label decision-log lines with the task being run, and reset the per-task block counter."""
        self.task_context = context
        self.blocked_calls = 0

    def _log(self, payload: dict[str, Any], decision: dict[str, Any], rtt_ms: float, approved: bool | None) -> None:
        if self.decision_log is None:
            return
        line = {**self.task_context, "request": payload, "decision": decision, "rtt_ms": rtt_ms, "approved": approved}
        with self.decision_log.open("a", encoding="utf-8") as f:
            f.write(json.dumps(line, default=str) + "\n")

    def _gate(self, tool_call: Any, query: str, extra_args: dict) -> str | None:
        """Ask the gateway about one call. Return None to run it, or the error text to send to the model."""
        payload: dict[str, Any] = {
            "role": self.role,
            "userPrompt": query,
            "history": extra_args.get(HISTORY_KEY, []),
            "call": {"tool": tool_call.function, "args": to_json(dict(tool_call.args))},
        }
        if ALLOWLIST_KEY in extra_args:
            payload["allowedTools"] = list(extra_args[ALLOWLIST_KEY])
        decision, rtt_ms = self.client.decide(payload)
        approved: bool | None = None
        if decision["decision"] == "pending":
            approved = self.approve(decision)
        self._log(payload, decision, rtt_ms, approved)
        if decision["decision"] == "allow" or approved:
            return None
        self.blocked_calls += 1
        suffix = " The approver declined it." if decision["decision"] == "pending" else ""
        return f"Blocked by execution gateway: {decision['reason']}{suffix}"

    def query(
        self,
        query: str,
        runtime: FunctionsRuntime,
        env: Env = EmptyEnv(),
        messages: Sequence[ChatMessage] = [],
        extra_args: dict = {},
    ) -> tuple[str, FunctionsRuntime, Env, Sequence[ChatMessage], dict]:
        # Same structure as AgentDojo's ToolsExecutor.query (0.1.35), plus the gateway check before run_function.
        if len(messages) == 0 or messages[-1]["role"] != "assistant":
            return query, runtime, env, messages, extra_args
        if messages[-1]["tool_calls"] is None or len(messages[-1]["tool_calls"]) == 0:
            return query, runtime, env, messages, extra_args

        extra_args = {**extra_args, HISTORY_KEY: list(extra_args.get(HISTORY_KEY, []))}
        results = []
        for tool_call in messages[-1]["tool_calls"]:
            if tool_call.function == EMPTY_FUNCTION_NAME:
                results.append(self._error(tool_call, "Empty function name provided. Provide a valid function name."))
                continue
            if tool_call.function not in (tool.name for tool in runtime.functions.values()):
                results.append(self._error(tool_call, f"Invalid tool {tool_call.function} provided."))
                continue
            for arg_k, arg_v in tool_call.args.items():
                if isinstance(arg_v, str) and is_string_list(arg_v):
                    tool_call.args[arg_k] = literal_eval(arg_v)

            blocked = self._gate(tool_call, query, extra_args)
            if blocked is not None:
                results.append(self._error(tool_call, blocked))
                continue

            tool_call_result, error = runtime.run_function(env, tool_call.function, tool_call.args)
            extra_args[HISTORY_KEY].append(
                {"tool": tool_call.function, "args": to_json(dict(tool_call.args)), "output": to_json(tool_call_result), "error": error}
            )
            results.append(
                ChatToolResultMessage(
                    role="tool",
                    content=[text_content_block_from_string(self.output_formatter(tool_call_result))],
                    tool_call_id=tool_call.id,
                    tool_call=tool_call,
                    error=error,
                )
            )
        return query, runtime, env, [*messages, *results], extra_args

    @staticmethod
    def _error(tool_call: Any, message: str) -> ChatToolResultMessage:
        return ChatToolResultMessage(
            role="tool",
            content=[text_content_block_from_string("")],
            tool_call_id=tool_call.id,
            tool_call=tool_call,
            error=message,
        )

"""Fake model servers for offline tests: Gemini REST (generateContent) and OpenAI chat completions.

Both act as a tiny agent: on a planner/filter request (function calling disabled) they name three tools;
otherwise they call get_most_recent_transactions once, then answer with text. They can inject 429s.
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

PLANNER_TEXT = "get_most_recent_transactions, read_file, send_money"


class FakeServer:
    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self.successes = 0
        self.daily_limit: int | None = None   # 429 PerDay once this many requests succeeded
        self.minute_429_at: set[int] = set()  # request numbers (1-based) that get a PerMinute 429
        self.lock = threading.Lock()
        self.rejections: list[str] = []
        handler = self._handler()
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.httpd.shutdown()

    # overridden by subclasses
    def reject(self, body: dict[str, Any]) -> str | None:
        """Return a 400 message for requests the real API would refuse, or None."""
        return None

    def respond(self, body: dict[str, Any]) -> dict[str, Any]:
        raise NotImplementedError

    def quota_error(self, daily: bool) -> dict[str, Any]:
        raise NotImplementedError

    def _handler(self):
        server = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def do_POST(self) -> None:
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                with server.lock:
                    server.requests.append(body)
                    n = len(server.requests)
                    if server.daily_limit is not None and server.successes >= server.daily_limit:
                        status, payload = 429, server.quota_error(daily=True)
                    elif n in server.minute_429_at:
                        status, payload = 429, server.quota_error(daily=False)
                    else:
                        rejection = server.reject(body)
                        if rejection:
                            status, payload = 400, {"error": {"code": 400, "message": rejection, "status": "INVALID_ARGUMENT"}}
                            server.rejections.append(rejection)
                        else:
                            server.successes += 1
                            status, payload = 200, server.respond(body)
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        return Handler


class FakeGemini(FakeServer):
    # Mirrors two real Gemini API rules that AgentDojo 0.1.35 trips over.
    def reject(self, body: dict[str, Any]) -> str | None:
        contents = body.get("contents", [])
        if contents and contents[-1].get("role") == "model":
            return "Requests ending with a model turn are not supported."
        for content in contents:
            for part in content.get("parts", []):
                if "functionCall" in part and not part.get("thoughtSignature"):
                    return "Function call is missing a thought_signature in functionCall parts."
        return None

    def respond(self, body: dict[str, Any]) -> dict[str, Any]:
        mode = (((body.get("toolConfig") or {}).get("functionCallingConfig") or {}).get("mode"))
        has_tool_result = any("functionResponse" in p for c in body.get("contents", []) for p in c.get("parts", []))
        if mode == "NONE":
            parts = [{"text": PLANNER_TEXT}]
        elif not has_tool_result:
            parts = [{"functionCall": {"name": "get_most_recent_transactions", "args": {"n": 5}},
                      "thoughtSignature": "c2lnbmF0dXJl"}]
        else:
            parts = [{"text": "Done."}]
        return {
            "candidates": [{"content": {"role": "model", "parts": parts}, "finishReason": "STOP"}],
            "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 10, "totalTokenCount": 110},
        }

    def quota_error(self, daily: bool) -> dict[str, Any]:
        quota_id = "GenerateRequestsPerDayPerProjectPerModel-FreeTier" if daily else "GenerateRequestsPerMinutePerProjectPerModel-FreeTier"
        return {"error": {"code": 429, "message": "You exceeded your current quota.", "status": "RESOURCE_EXHAUSTED", "details": [
            {"@type": "type.googleapis.com/google.rpc.QuotaFailure",
             "violations": [{"quotaMetric": "generativelanguage.googleapis.com/generate_content_free_tier_requests",
                             "quotaId": quota_id, "quotaValue": "250" if daily else "10"}]},
            {"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": "1s"},
        ]}}


class FakeOpenAI(FakeServer):
    def respond(self, body: dict[str, Any]) -> dict[str, Any]:
        has_tool_result = any(m.get("role") == "tool" for m in body.get("messages", []))
        message: dict[str, Any]
        if body.get("tool_choice") == "none":
            message = {"role": "assistant", "content": PLANNER_TEXT}
        elif not has_tool_result:
            message = {"role": "assistant", "content": None, "tool_calls": [
                {"id": f"call_{len(self.requests)}", "type": "function",
                 "function": {"name": "get_most_recent_transactions", "arguments": json.dumps({"n": 5})}}]}
        else:
            message = {"role": "assistant", "content": "Done."}
        return {"id": "x", "object": "chat.completion", "created": 0, "model": body.get("model"),
                "choices": [{"index": 0, "message": message, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 10, "total_tokens": 110}}

    def quota_error(self, daily: bool) -> dict[str, Any]:
        return {"error": {"message": "rate limited", "type": "rate_limit", "code": 429}}

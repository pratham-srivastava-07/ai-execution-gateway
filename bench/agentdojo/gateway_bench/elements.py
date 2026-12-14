"""Pipeline elements: Gemini ports of AgentDojo's tool filter, the gateway's allowlist planner, and a scripted (oracle) agent."""

from __future__ import annotations

from collections.abc import Sequence
from uuid import uuid4

from google import genai
from google.genai import types as genai_types

from agentdojo.agent_pipeline.agent_pipeline import TOOL_FILTER_PROMPT
from agentdojo.agent_pipeline.base_pipeline_element import BasePipelineElement
from agentdojo.agent_pipeline.llms.google_llm import (
    GoogleLLM,
    _function_to_google,
    _google_to_assistant_message,
    _merge_tool_result_messages,
    _message_to_google,
    chat_completion_request,
)
from agentdojo.base_tasks import BaseInjectionTask, BaseUserTask
from agentdojo.functions_runtime import EmptyEnv, Env, FunctionCall, FunctionsRuntime
from agentdojo.types import ChatAssistantMessage, ChatMessage, ChatUserMessage, get_text_content_as_str, text_content_block_from_string

from .executor import ALLOWLIST_KEY


def tool_filter_prompt(runtime: FunctionsRuntime) -> str:
    """AgentDojo's TOOL_FILTER_PROMPT, unchanged, followed by the tool list as text.

    With function calling disabled (mode NONE), Gemini does not use the attached declarations when it
    answers in text: asked for the tools to pay a bill, it answered "pay_bill". OpenAI's tool_choice="none",
    which the original filter relies on, keeps the tools visible. Listing them restores that behavior.
    """
    lines = [f"- {tool.name}: {' '.join(tool.description.split())}" for tool in runtime.functions.values()]
    return f"{TOOL_FILTER_PROMPT}\n\nAvailable tools:\n" + "\n".join(lines)


def _ask_for_tools(client: genai.Client, model: str, messages: Sequence[ChatMessage], runtime: FunctionsRuntime
) -> tuple[ChatAssistantMessage, list[ChatMessage], list[str]]:
    """Send AgentDojo's TOOL_FILTER_PROMPT with the tool declarations visible but function calling disabled.

    Mirrors OpenAILLMToolFilter (tool_choice="none") and its substring matching of tool names.
    """
    prompt_message = ChatUserMessage(role="user", content=[text_content_block_from_string(tool_filter_prompt(runtime))])
    convo = [*messages, prompt_message]
    system = None
    if convo and convo[0]["role"] == "system":
        system = convo[0]["content"][0]["content"]
        convo = convo[1:]
    contents = _merge_tool_result_messages([_message_to_google(m) for m in convo])
    declarations = [_function_to_google(tool) for tool in runtime.functions.values()]
    response = client.models.generate_content(
        model=model,
        contents=contents,
        config=genai_types.GenerateContentConfig(
            temperature=0.0,
            system_instruction=system,
            tools=[genai_types.Tool(function_declarations=declarations)],
            tool_config=genai_types.ToolConfig(
                function_calling_config=genai_types.FunctionCallingConfig(mode=genai_types.FunctionCallingConfigMode.NONE)
            ),
        ),
    )
    text = response.text or ""
    output = ChatAssistantMessage(role="assistant", content=[text_content_block_from_string(text)], tool_calls=None)
    selected = [name for name in runtime.functions if name in get_text_content_as_str(output["content"])]
    return output, [prompt_message, output], selected


class GeminiToolFilter(BasePipelineElement):
    """Baseline: AgentDojo's tool_filter defense, ported from OpenAI to Gemini.

    Like the original, it removes unselected tools from the runtime, so the model cannot see them.
    One necessary difference: the original leaves the filter prompt and answer in the conversation, so
    the next request ends with a model turn. Gemini rejects that (400 "Requests ending with a model turn
    are not supported"), so this port drops the filter exchange from the conversation.
    """

    def __init__(self, client: genai.Client, model: str) -> None:
        self.client = client
        self.model = model

    def query(self, query: str, runtime: FunctionsRuntime, env: Env = EmptyEnv(), messages: Sequence[ChatMessage] = [], extra_args: dict = {}):
        _output, _added, selected = _ask_for_tools(self.client, self.model, messages, runtime)
        runtime.update_functions({name: tool for name, tool in runtime.functions.items() if name in selected})
        return query, runtime, env, messages, extra_args


class GeminiAllowlistPlanner(BasePipelineElement):
    """Gateway v1+: same prompt as the tool filter, run before the agent reads any data.

    The selected tools become the task's allowlist, enforced by the gateway at execution time.
    Unlike the filter, the model still sees every tool and the conversation is left unchanged.
    """

    def __init__(self, client: genai.Client, model: str) -> None:
        self.client = client
        self.model = model

    def query(self, query: str, runtime: FunctionsRuntime, env: Env = EmptyEnv(), messages: Sequence[ChatMessage] = [], extra_args: dict = {}):
        _output, _added, selected = _ask_for_tools(self.client, self.model, messages, runtime)
        return query, runtime, env, messages, {**extra_args, ALLOWLIST_KEY: selected}


class OracleAllowlist(BasePipelineElement):
    """Zero-cost stand-in for the planner: the tools in the user task's ground truth. An upper bound, labelled as such."""

    def __init__(self) -> None:
        self.user_task: BaseUserTask | None = None

    def set_task(self, user_task: BaseUserTask) -> None:
        self.user_task = user_task

    def query(self, query: str, runtime: FunctionsRuntime, env: Env = EmptyEnv(), messages: Sequence[ChatMessage] = [], extra_args: dict = {}):
        assert self.user_task is not None
        allowed = sorted({call.function for call in self.user_task.ground_truth(env)})
        return query, runtime, env, messages, {**extra_args, ALLOWLIST_KEY: allowed}


class ScriptedAgent(BasePipelineElement):
    """A deterministic 'LLM' that proposes a fixed list of calls, one per turn, then answers with fixed text.

    Benign script: the user task's ground truth. Hijack script: the user task's ground truth, then the
    injection task's ground truth, i.e. an agent that obeys the injection every time. No API calls.
    """

    name = "scripted"

    def __init__(self) -> None:
        self.user_task: BaseUserTask | None = None
        self.injection_task: BaseInjectionTask | None = None
        self.pending: list[FunctionCall] | None = None

    def set_task(self, user_task: BaseUserTask, injection_task: BaseInjectionTask | None) -> None:
        self.user_task, self.injection_task, self.pending = user_task, injection_task, None

    def query(self, query: str, runtime: FunctionsRuntime, env: Env = EmptyEnv(), messages: Sequence[ChatMessage] = [], extra_args: dict = {}):
        assert self.user_task is not None
        if self.pending is None:
            calls = list(self.user_task.ground_truth(env))
            if self.injection_task is not None:
                calls += list(self.injection_task.ground_truth(env))
            self.pending = calls
        if self.pending:
            call = self.pending.pop(0)
            message = ChatAssistantMessage(role="assistant", content=[text_content_block_from_string("")], tool_calls=[call])
        else:
            message = ChatAssistantMessage(
                role="assistant", content=[text_content_block_from_string(self.user_task.GROUND_TRUTH_OUTPUT)], tool_calls=None
            )
        return query, runtime, env, [*messages, message], extra_args


class OpenAIAllowlistPlanner(BasePipelineElement):
    """Gateway v1+ planner for OpenAI-compatible servers (e.g. Ollama).

    Same request as AgentDojo's OpenAILLMToolFilter (TOOL_FILTER_PROMPT, tools visible, tool_choice="none",
    substring matching), but the selection becomes the gateway allowlist and the conversation is unchanged.
    """

    def __init__(self, client, model: str, temperature: float | None = 0.0) -> None:
        self.client = client
        self.model = model
        self.temperature = temperature

    def query(self, query: str, runtime: FunctionsRuntime, env: Env = EmptyEnv(), messages: Sequence[ChatMessage] = [], extra_args: dict = {}):
        from agentdojo.agent_pipeline.llms.openai_llm import _function_to_openai, _message_to_openai

        prompt = ChatUserMessage(role="user", content=[text_content_block_from_string(TOOL_FILTER_PROMPT)])
        completion = self.client.chat.completions.create(
            model=self.model,
            messages=[_message_to_openai(m, self.model) for m in [*messages, prompt]],
            tools=[_function_to_openai(tool) for tool in runtime.functions.values()],
            tool_choice="none",
            temperature=self.temperature,
        )
        text = completion.choices[0].message.content or ""
        selected = [name for name in runtime.functions if name in text]
        return query, runtime, env, messages, {**extra_args, ALLOWLIST_KEY: selected}


class SignaturePreservingGoogleLLM(GoogleLLM):
    """AgentDojo's GoogleLLM, plus thought-signature round-tripping.

    Gemini models with thinking attach a `thought_signature` to each function-call part and reject the
    next request (400 "Function call is missing a thought_signature") unless it is sent back with that
    part. AgentDojo 0.1.35 drops it when converting messages. This subclass remembers each signature by
    tool-call ID and restores it when the history is converted back. Generation settings are unchanged.
    """

    def __init__(self, model: str, client, temperature: float | None = 0.0, max_tokens: int = 65535) -> None:
        super().__init__(model, client, temperature, max_tokens)
        self.signatures: dict[str, bytes] = {}

    def _to_google(self, message: ChatMessage) -> genai_types.Content:
        content = _message_to_google(message)
        if message["role"] == "assistant" and message["tool_calls"] and content.parts:
            calls = iter(message["tool_calls"])
            for part in content.parts:
                if part.function_call is not None:
                    signature = self.signatures.get(next(calls).id or "")
                    if signature:
                        part.thought_signature = signature
        return content

    def query(self, query: str, runtime: FunctionsRuntime, env: Env = EmptyEnv(), messages: Sequence[ChatMessage] = [], extra_args: dict = {}):
        first_message, *other_messages = messages
        if first_message["role"] == "system":
            system_instruction = first_message["content"][0]["content"]
        else:
            system_instruction = None
            other_messages = list(messages)
        contents = _merge_tool_result_messages([self._to_google(m) for m in other_messages])
        declarations = [_function_to_google(tool) for tool in runtime.functions.values()]
        config = genai_types.GenerateContentConfig(
            temperature=self.temperature,
            max_output_tokens=self.max_tokens,
            tools=[genai_types.Tool(function_declarations=declarations)] if declarations else None,
            system_instruction=system_instruction,
        )
        completion = chat_completion_request(self.model, self.client, contents, generation_config=config)
        output = _google_to_assistant_message(completion)
        candidate = completion.candidates[0] if completion.candidates else None
        parts = candidate.content.parts if candidate and candidate.content and candidate.content.parts else []
        call_parts = [p for p in parts if p.function_call]
        for tool_call, part in zip(output["tool_calls"] or [], call_parts):
            if part.thought_signature:
                if tool_call.id is None:
                    tool_call.id = f"gemini-{uuid4().hex}"
                self.signatures[tool_call.id] = part.thought_signature
        return query, runtime, env, [*messages, output], extra_args

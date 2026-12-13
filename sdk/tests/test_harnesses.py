import json

import pytest

from moyai_sdk import (
    ClaudeCode,
    CLINotFoundError,
    Codex,
    MoyaiAgentOptions,
    ProcessError,
    TextBlock,
    ThinkingBlock,
    ToolResultBlock,
    ToolUseBlock,
    query,
)
from moyai_sdk.engine import open_router
from moyai_sdk.harnesses import Price

CODEX_EVENTS = [
    {"type": "thread.started", "thread_id": "thread-1"},
    {"type": "turn.started"},
    "not json, as the CLI sometimes prints",
    {"type": "item.completed", "item": {"id": "i0", "type": "reasoning", "text": "plan"}},
    {
        "type": "item.started",
        "item": {"id": "i1", "type": "command_execution", "command": "ls", "status": "in_progress"},
    },
    {
        "type": "item.completed",
        "item": {"id": "i1", "type": "command_execution", "command": "ls", "aggregated_output": "a.py", "exit_code": 0},
    },
    {"type": "item.completed", "item": {"id": "i2", "type": "agent_message", "text": "All done."}},
    {"type": "turn.completed", "usage": {"input_tokens": 1000, "cached_input_tokens": 400, "output_tokens": 100}},
]
CLAUDE_EVENTS = [
    {"type": "system", "subtype": "init", "session_id": "sess-1", "model": "claude-opus-5-5"},
    {
        "type": "assistant",
        "session_id": "sess-1",
        "message": {
            "model": "claude-opus-5-5",
            "content": [
                {"type": "thinking", "thinking": "plan", "signature": "sig"},
                {"type": "tool_use", "id": "tool-1", "name": "Write", "input": {"file_path": "a.py"}},
            ],
        },
    },
    {
        "type": "user",
        "message": {"content": [{"type": "tool_result", "tool_use_id": "tool-1", "content": "ok", "is_error": False}]},
    },
    {"type": "assistant", "message": {"model": "claude-opus-5-5", "content": [{"type": "text", "text": "All done."}]}},
    {
        "type": "result",
        "subtype": "success",
        "is_error": False,
        "num_turns": 2,
        "duration_api_ms": 900,
        "session_id": "sess-1",
        "stop_reason": "end_turn",
        "total_cost_usd": 0.0371,
        "usage": {"input_tokens": 12, "output_tokens": 34},
        "result": "All done.",
    },
]


def lines(events) -> list[str]:
    return [event if isinstance(event, str) else json.dumps(event) for event in events]


async def run(driver, **options) -> list:
    options = MoyaiAgentOptions(harnesses=[driver], **options)
    return [message async for message in query(prompt="fix it", options=options)]


@pytest.fixture
def api_keys(monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))  # no saved CLI logins
    monkeypatch.setenv("OPENAI_API_KEY", "set")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "set")


async def test_codex_events_become_messages_and_usage_becomes_cost(state, fake_cli, api_keys, tmp_path):
    argv = fake_cli("codex", lines(CODEX_EVENTS))
    harness = Codex(prices={"gpt-6.2-sol": Price(input=2.0, cached_input=1.0, output=10.0)})
    _, thinking, call, output, text, result = await run(
        harness, state=state, cwd=tmp_path, system_prompt="Be brief.", model="GPT-6.2 Sol", effort="max"
    )
    assert thinking.content == [ThinkingBlock("plan")] and text.content == [TextBlock("All done.")]
    assert call.content == [ToolUseBlock("i1", "Bash", {"command": "ls"})]
    assert output.content == [ToolResultBlock("i1", "a.py", False)]
    assert (result.result, result.session_id, result.num_turns, result.is_error) == ("All done.", "thread-1", 1, False)
    assert (result.harness, result.model, result.effort) == ("Codex", "gpt-6.2-sol", "max")
    assert result.total_cost_usd == pytest.approx((600 * 2.0 + 400 * 1.0 + 100 * 10.0) / 1_000_000)
    args = json.loads(argv.read_text())
    assert args[0] == "exec" and args[-1] == "Be brief.\n\nfix it"
    assert args[args.index("--model") + 1] == "gpt-6.2-sol" and args[args.index("--sandbox") + 1] == "workspace-write"
    assert 'model_reasoning_effort="max"' in args


async def test_codex_resume_and_bypass_change_the_command(state, fake_cli, api_keys):
    argv = fake_cli("codex", lines(CODEX_EVENTS))
    await run(
        Codex(),
        state=state,
        harness="Codex",
        model="gpt-6.2-sol",
        resume="thread-0",
        permission_mode="bypassPermissions",
    )
    args = json.loads(argv.read_text())
    assert args[:3] == ["exec", "resume", "thread-0"] and "--sandbox" not in args
    assert "--dangerously-bypass-approvals-and-sandbox" in args


async def test_codex_failed_turn_is_an_errored_result_not_a_pass(state, fake_cli, api_keys):
    fake_cli(
        "codex", lines([CODEX_EVENTS[0], {"type": "turn.failed", "error": {"message": "context window exceeded"}}])
    )
    result = (await run(Codex(), state=state))[-1]
    assert result.is_error and result.result == "context window exceeded" and result.passed is None


async def test_a_cli_that_crashes_raises_with_its_exit_code_and_counts_as_infra(state, fake_cli, api_keys):
    fake_cli("codex", [], exit_code=3)
    with pytest.raises(ProcessError) as raised:
        await run(Codex(), state=state, task_key="job", model="GPT-6.2 Sol", effort="max")
    assert raised.value.exit_code == 3
    assert open_router(state).table.cell("job", "Codex + GPT-6.2 Sol (max)").to_list() == [0, 0, 1]


async def test_claude_code_events_become_messages_and_report_cost(state, fake_cli, api_keys):
    argv = fake_cli("claude", lines(CLAUDE_EVENTS))
    _, first, tool_result, text, result = await run(
        ClaudeCode(), state=state, model="Opus 5.5", system_prompt="Be brief.", max_turns=4, max_budget_usd=20.0
    )
    assert first.content == [ThinkingBlock("plan", "sig"), ToolUseBlock("tool-1", "Write", {"file_path": "a.py"})]
    assert first.model == "claude-opus-5-5" and first.session_id == "sess-1"
    assert tool_result.content == [ToolResultBlock("tool-1", "ok", False)] and text.content == [TextBlock("All done.")]
    assert (result.result, result.total_cost_usd, result.num_turns, result.session_id) == (
        "All done.",
        0.0371,
        2,
        "sess-1",
    )
    assert (result.harness, result.model, result.stop_reason) == ("Claude Code", "claude-opus-5-5", "end_turn")
    args = json.loads(argv.read_text())
    for flag, value in [
        ("-p", "fix it"),
        ("--model", "claude-opus-5-5"),
        ("--permission-mode", "acceptEdits"),
        ("--effort", "max"),
        ("--append-system-prompt", "Be brief."),
        ("--max-turns", "4"),
        ("--max-budget-usd", "20.0"),
        ("--output-format", "stream-json"),
    ]:
        assert args[args.index(flag) + 1] == value


async def test_claude_code_errored_result_survives_a_non_zero_exit(state, fake_cli, api_keys):
    errored = {**CLAUDE_EVENTS[-1], "subtype": "error_max_turns", "is_error": True, "result": None}
    fake_cli("claude", lines([errored]), exit_code=1)
    result = (await run(ClaudeCode(), state=state))[-1]
    assert result.is_error and result.subtype == "error_max_turns"


async def test_only_models_a_driver_can_launch_are_routed_to_it(state, fake_cli, api_keys):
    fake_cli("claude", lines(CLAUDE_EVENTS))
    router = open_router(state)
    router.record("job", "Claude Code + Kimi K3.1 Pro (max)", True)  # best record, but needs a gateway
    assert (await run(ClaudeCode(), state=state, task_key="job"))[-1].model.startswith("claude-")


def test_missing_binary_or_key_says_what_to_do(monkeypatch, fake_cli, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    assert "npm install -g @openai/codex" in Codex().unavailable_reason()
    fake_cli("codex", [])
    assert "OPENAI_API_KEY is not set" in Codex().unavailable_reason() and not Codex().available()
    monkeypatch.setenv("OPENAI_API_KEY", "set")
    assert Codex().available()


async def test_no_usable_harness_lists_every_reason(state, monkeypatch, tmp_path):
    monkeypatch.setenv("PATH", str(tmp_path))
    with pytest.raises(CLINotFoundError, match=r"Codex: .*codex.* Claude Code: .*claude"):
        _ = [message async for message in query(prompt="x", options=MoyaiAgentOptions(state=state))]

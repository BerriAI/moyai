"""SDK behavior checks; live-model proof is recorded separately."""

import pytest
from pydantic_ai import Agent
from pydantic_ai.exceptions import UnexpectedModelBehavior
from pydantic_ai.messages import ModelResponse, TextPart, ThinkingPart, ToolCallPart
from pydantic_ai.models.function import FunctionModel

from moyai.commentary import Commentary, saved_commentary
from moyai.contracts import RunScope


def text(content, phase):
    return TextPart(content, provider_name="openai", provider_details={"phase": phase})


@pytest.mark.parametrize("with_tool", [False, True])
async def test_commentary_continues_and_remains_in_native_history(with_tool):
    count, calls = 0, []

    def inspect() -> str:
        """Inspect the test item."""
        calls.append("inspect")
        return "Observed."

    def model(messages, info):
        nonlocal count
        count += 1
        if count == 1:
            return ModelResponse(parts=[
                text("I will inspect it.", "commentary"),
                *([ToolCallPart("inspect", {}, tool_call_id="inspect")] if with_tool else []),
            ])
        return ModelResponse(parts=[text("Verified result.", "final_answer")])

    result = await Agent(FunctionModel(model), tools=[inspect], capabilities=[Commentary()]).run(
        "Inspect", deps=RunScope("s", "t", "u", "test"),
    )
    assert count == 2 and result.output == "Verified result."
    assert calls == (["inspect"] if with_tool else [])
    assert any(
        isinstance(part, TextPart) and part.provider_details == {"phase": "commentary"}
        for message in result.all_messages() for part in message.parts
    )


async def test_same_response_keeps_commentary_out_of_final_output_without_rewriting_history():
    response = ModelResponse(parts=[text("Checking.", "commentary"), text("Result.", "final_answer")])
    result = await Agent(FunctionModel(lambda messages, info: response), capabilities=[Commentary()]).run(
        "Inspect", deps=RunScope("s", "t", "u", "test"),
    )
    assert result.output == "Result."
    saved = result.all_messages()[-1]
    assert len(saved.parts) == 2
    assert saved.parts[0].content == "Checking."


async def test_unphased_final_answers_keep_native_behavior():
    result = await Agent(
        FunctionModel(lambda messages, info: ModelResponse(parts=[TextPart("Legacy answer.")])),
        capabilities=[Commentary()],
    ).run("Inspect", deps=RunScope("s", "t", "u", "test"))
    assert result.output == "Legacy answer."


def test_saved_progress_omits_private_reasoning_children_and_final_text():
    messages = [
        ModelResponse(run_id="root", parts=[
            ThinkingPart("private reasoning"), text("Checking.", "commentary"), text("Result.", "final_answer"),
        ]),
        ModelResponse(run_id="child", parts=[text("Child-private progress.", "commentary")]),
        ModelResponse(run_id="root", parts=[TextPart("Legacy progress."), ToolCallPart("read", {})]),
        ModelResponse(run_id="root", parts=[TextPart("Legacy final.")]),
    ]
    assert [item["text"] for item in saved_commentary(messages, "root")] == ["Checking.", "Legacy progress."]


async def test_commentary_only_loop_is_bounded_by_native_retry_budget():
    calls = []

    def model(messages, info):
        calls.append(1)
        return ModelResponse(parts=[text("Still checking.", "commentary")])

    with pytest.raises(UnexpectedModelBehavior):
        await Agent(FunctionModel(model), capabilities=[Commentary()], retries=2).run(
            "Inspect", deps=RunScope("s", "t", "u", "test"),
        )
    assert len(calls) == 3


def test_public_events_preserve_phase_but_never_thinking():
    from pydantic_ai.messages import PartEndEvent, PartStartEvent

    from moyai.presentation import public_event

    for event_type in (PartStartEvent, PartEndEvent):
        assert public_event(event_type(index=0, part=text("Update", "commentary")))["phase"] == "commentary"
        assert public_event(event_type(index=0, part=ThinkingPart("private"))) is None

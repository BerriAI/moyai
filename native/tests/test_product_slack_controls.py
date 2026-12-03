"""Slack text answers retain SDK call identity and AskUser validation."""

import json

import pytest
from fastapi import HTTPException
from pydantic_ai import DeferredToolRequests
from pydantic_ai.messages import ToolCallPart

from moyai.product_slack_controls import question_results


def repeated_questions():
    return DeferredToolRequests(calls=[
        ToolCallPart("ask_user_question", {"questions": [
            {"header": "Color", "question": "Which card color?",
             "options": [{"label": "Red"}, {"label": "Blue"}]},
        ]}, tool_call_id="ask-card"),
        ToolCallPart("ask_user_question", {"questions": [
            {"header": "Color", "question": "Which badge colors?", "multi_select": True,
             "options": [{"label": "Green"}, {"label": "Gold"}]},
            {"header": "Reason", "question": "Why these colors?",
             "options": [{"label": "Brand"}, {"label": "Contrast"}]},
        ]}, tool_call_id="ask-badge"),
    ])


def repeated_answers():
    return {"ask-card": {"Color": "Blue"},
            "ask-badge": {"Color": ["Green", "Gold"], "Reason": "Matches the launch."}}


@pytest.mark.parametrize("encoded", [False, True])
def test_call_keyed_answers_preserve_repeated_headings_multiselect_and_custom_text(encoded):
    answers = repeated_answers()
    assert question_results(repeated_questions(), json.dumps(answers) if encoded else answers) == {
        "ask-card": {"Color": ["Blue"]},
        "ask-badge": {"Color": ["Green", "Gold"], "Reason": ["Matches the launch."]},
    }


@pytest.mark.parametrize("answer", [
    "Blue",
    {"Color": "Blue", "Reason": "Brand"},
    {"ask-card": {"Color": "Blue"}},
    {**repeated_answers(), "unknown-call": {"Color": "Red"}},
    {**repeated_answers(), "approval-call": True},
    {**repeated_answers(), "secure-call": {"secret": "not a question answer"}},
    {"wrong-card": {"Color": "Blue"}, "ask-badge": repeated_answers()["ask-badge"]},
    {**repeated_answers(), "ask-card": {"Color": "Blue", "extra": "answer"}},
    {**repeated_answers(), "ask-card": {"Color": ["Red", "Blue"]}},
    {**repeated_answers(), "ask-card": {"Color": ["Blue", "Blue"]}},
    {**repeated_answers(), "ask-card": {"Color": ["Green"]}},
    {**repeated_answers(), "ask-card": {"Color": {"selected": ["Blue"]}}},
    {**repeated_answers(), "ask-card": "Blue"},
    {**repeated_answers(), "ask-badge": {"Color": ["Green"]}},
    {**repeated_answers(), "ask-badge": {"Color": [], "Reason": "Brand"}},
    {**repeated_answers(), "ask-badge": {"Color": ["Green"], "Reason": " "}},
    {**repeated_answers(), "ask-badge": {"Color": ["Green"], "Reason": "bad\u0000answer"}},
])
def test_call_keyed_answers_reject_incomplete_or_unmatched_results(answer):
    with pytest.raises(HTTPException) as denied:
        question_results(repeated_questions(), json.dumps(answer) if isinstance(answer, dict) else answer)
    assert denied.value.status_code == 422


@pytest.mark.parametrize("answer", ["Blue", '{"Color": "Blue"}', {"Color": "Blue"},
                                  {"Color": {"Color": "Blue"}}])
def test_single_question_keeps_text_heading_and_call_keyed_syntax_even_when_id_matches_heading(answer):
    pending = repeated_questions()
    pending.calls = pending.calls[:1]
    pending.calls[0].tool_call_id = "Color"
    assert question_results(pending, answer) == {"Color": {"Color": ["Blue"]}}


def test_unique_headings_keep_existing_flat_syntax():
    pending = repeated_questions()
    pending.calls = pending.calls[1:]
    assert question_results(pending, '{"Color": ["Green", "Gold"], "Reason": "Custom reason"}') == {
        "ask-badge": {"Color": ["Green", "Gold"], "Reason": ["Custom reason"]},
    }


@pytest.mark.parametrize("extra", [{"approval-call": True}, {"secure-call": {"value": "not an answer"}}])
def test_question_answers_cannot_resolve_other_pending_tool_calls(extra):
    pending = repeated_questions()
    pending.approvals.append(ToolCallPart("account_create_issue", {}, tool_call_id="approval-call"))
    pending.calls.append(ToolCallPart("request_credentials", {}, tool_call_id="secure-call"))
    answers = repeated_answers()
    results = pending.build_results(calls=question_results(pending, answers))
    remaining = pending.remaining(results)
    assert remaining is not None
    assert [call.tool_call_id for call in remaining.calls] == ["secure-call"]
    assert [call.tool_call_id for call in remaining.approvals] == ["approval-call"]
    with pytest.raises(HTTPException) as denied:
        question_results(pending, {**answers, **extra})
    assert denied.value.status_code == 422

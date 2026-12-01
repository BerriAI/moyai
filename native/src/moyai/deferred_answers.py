"""Validate human answers with the same SDK protocol on every input surface."""

from typing import Any

from fastapi import HTTPException
from pydantic import TypeAdapter
from pydantic_ai import DeferredToolRequests, DeferredToolResults
from pydantic_ai_harness.ask_user import AskUserRequest, AskUserResponse, ask_user_result

from .contracts import ApprovalReply


def answer_results(
    pending: DeferredToolRequests, body: ApprovalReply, *,
    calls: dict[str, Any] | None = None, approvals: dict[str, Any] | None = None,
) -> DeferredToolResults:
    resolved = dict(calls or {})
    questions = {call.tool_call_id: call for call in pending.calls}
    for identity, value in body.answers.items():
        call = questions.get(identity)
        if call is None or call.tool_name != "ask_user_question":
            raise HTTPException(422, "Unknown question.")
        try:
            resolved[identity] = ask_user_result(
                AskUserRequest.from_tool_call(call), TypeAdapter(AskUserResponse).validate_python(value),
            )
        except ValueError as error:
            raise HTTPException(422, "Provide a valid response to each question.") from error
    try:
        results = pending.build_results(approvals={**(approvals or {}), **body.approvals}, calls=resolved)
        if pending.remaining(results) is not None:
            raise ValueError("Deferred requests are incomplete.")
    except (ValueError, KeyError) as error:
        raise HTTPException(422, "Complete every current question, approval, and secure access request.") from error
    return results

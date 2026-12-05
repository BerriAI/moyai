"""Real SDK/Temporal regression coverage; live-model proof is separate."""

from __future__ import annotations

from collections import Counter

import pytest
from pydantic_ai import Agent
from pydantic_ai.exceptions import UsageLimitExceeded
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart, UserPromptPart
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.usage import RequestUsage, UsageLimits
from test_bundled_skills_startup import scripted_model

from moyai.request_limits import UnlimitedModelRequests


def loop_model(*, delegated: bool, rounds: int, calls: Counter):
    def respond(messages, info):
        prompts = " ".join(
            str(part.content) for message in messages for part in message.parts
            if isinstance(part, UserPromptPart)
        )
        child = "DELEGATE_REQUEST_LIMIT_PROBE" in prompts
        lane = "child" if child else "parent"
        calls[lane] += 1
        if delegated and not child:
            returned = any(
                isinstance(part, ToolReturnPart) and part.tool_name == "delegate_task"
                for message in messages for part in message.parts
            )
            if not returned:
                return ModelResponse(parts=[ToolCallPart(
                    "delegate_task",
                    {"agent_name": "self", "task": "DELEGATE_REQUEST_LIMIT_PROBE"},
                    tool_call_id="delegate-probe",
                )])
            return ModelResponse(parts=[TextPart("Delegation completed.")])
        if calls[lane] <= rounds:
            return ModelResponse(parts=[ToolCallPart(
                "read_plan", {}, tool_call_id=f"{lane}-read-{calls[lane]}",
            )])
        return ModelResponse(parts=[TextPart("All requested rounds completed.")])

    return scripted_model(respond)


async def test_non_request_usage_limits_still_stop_execution():
    agent = Agent(
        FunctionModel(lambda messages, info: ModelResponse(
            parts=[TextPart("A response with measured usage.")],
            usage=RequestUsage(input_tokens=10, output_tokens=2),
        )),
        capabilities=[UnlimitedModelRequests()],
    )
    with pytest.raises(UsageLimitExceeded, match="input_tokens_limit"):
        await agent.run("Count the measured usage.", usage_limits=UsageLimits(input_tokens_limit=1))

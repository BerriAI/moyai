"""Installed SDK/Temporal payload contracts; controlled models are supplementary."""

from types import SimpleNamespace
from typing import get_type_hints
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from app.credentials import Capability
from fastapi import HTTPException
from pydantic_ai import Agent, Conversation
from pydantic_ai.durable_exec.temporal import PydanticAIPayloadConverter
from pydantic_ai.messages import ModelResponse, RetryPromptPart, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel
from temporalio.converter import DataConverter
from test_bot_execution import active_bot
from test_bots import create

from moyai.bot_peer_contracts import BotPrivatePeerChoices
from moyai.bot_peer_proposals import BotPeerProposalInput, BotPeerProposalReceipt
from moyai.bot_peer_tools import BotPeerTools
from moyai.bot_secret_changes import BotSecretChangeInput
from moyai.bot_secret_requests import BotSecretRequestInput
from moyai.bot_secret_tools import BotSecretTools
from moyai.bot_tool_results import BotToolRejection
from moyai.contracts import RunScope

OPERATIONS = ("request", "change", "private_request", "private_choices", "propose_request")
CONVERTER = DataConverter(payload_converter_class=PydanticAIPayloadConverter)


def operation(name, effect):
    call = AsyncMock(side_effect=effect)
    if name in {"request", "change"}:
        service = SimpleNamespace(request=call, available=AsyncMock(return_value=True))
        capability = BotSecretTools(service, service)
        request = (
            BotSecretRequestInput(capability=Capability(provider="generic", name="test"), reason="Test.")
            if name == "request" else BotSecretChangeInput(action="remove", key="TEST_KEY", reason="Test.")
        )
        return capability, (request,), call
    private = SimpleNamespace(request=call, choices=call, available=AsyncMock(return_value=True))
    capability = BotPeerTools(SimpleNamespace(
        bot_peers=SimpleNamespace(private=private),
        bot_peer_requests=SimpleNamespace(proposals=SimpleNamespace(propose=call)),
    ))
    capability.proposal_available = AsyncMock(return_value=True)
    args = {
        "private_request": (uuid4(),), "private_choices": (),
        "propose_request": ("call", BotPeerProposalInput(target_bot_id=uuid4(), action="request")),
    }[name]
    return capability, args, call


@pytest.mark.parametrize("name", OPERATIONS)
@pytest.mark.parametrize("error", [HTTPException(409, "Review changed."), PermissionError("private diagnostic")])
async def test_expected_refusal_is_data_inside_durable_operation(name, error):
    capability, args, call = operation(name, error)
    method = getattr(capability, name)
    result = await method(None, "run", *args)
    call.assert_awaited_once()
    payloads = await CONVERTER.encode([result])
    restored, = await CONVERTER.decode(payloads, [get_type_hints(method)["return"]])
    assert isinstance(restored, BotToolRejection)
    assert restored == result and "private diagnostic" not in restored.detail
    if isinstance(error, HTTPException):
        assert restored.detail == "Review changed."


@pytest.mark.parametrize("name", OPERATIONS)
@pytest.mark.parametrize("error", [HTTPException(503, "Unavailable."), RuntimeError("Database outage.")])
async def test_infrastructure_failure_is_not_converted_to_model_feedback(name, error):
    capability, args, _ = operation(name, error)
    with pytest.raises(type(error)) as raised:
        await getattr(capability, name)(None, "run", *args)
    assert raised.value is error


@pytest.mark.parametrize("name", OPERATIONS)
async def test_previous_success_payload_shape_still_decodes(name):
    old = {
        "private_choices": BotPrivatePeerChoices(items=[], truncated=False),
        "propose_request": BotPeerProposalReceipt(id="receipt", bot_id="source", state="pending", reason="Review."),
    }.get(name, "Request recorded.")
    capability, args, _ = operation(name, lambda *_args: old)
    method = getattr(capability, name)
    assert await method(None, "run", *args) == old
    # Encode the old bare successful result, with no new envelope/tag.
    restored, = await CONVERTER.decode(await CONVERTER.encode([old]), [get_type_hints(method)["return"]])
    assert type(restored) is type(old) and restored == old


@pytest.mark.parametrize("name", OPERATIONS)
async def test_sdk_translates_rejection_to_output_retry_or_failed_tool(runtime, actor, name):
    bot = (await create(runtime, actor, "SDK refusals")).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    scope = prepared.scope
    scope.bot_clarifications = scope.bot_coordinator_events = True
    capability, args, _ = operation(name, HTTPException(409, "Review changed."))
    outputs = capability.outputs if isinstance(capability, BotSecretTools) else [capability.private_output]
    if name in {"request", "change", "propose_request"}:
        tool = {
            "request": "bot_secret_request_access", "change": "bot_secret_change",
            "propose_request": "bot_peer_propose_request",
        }[name]
        arguments = {"request": args[-1].model_dump(mode="json")}
    elif name == "private_request":
        tool, arguments = "bot_peer_connect_private", {"target_bot_id": str(args[0])}
    else:
        tool, arguments = "bot_peer_private_choices", {}

    def model(messages, _info):
        parts = [part for message in messages for part in message.parts]
        feedback = [part for part in parts if isinstance(part, (RetryPromptPart, ToolReturnPart))]
        if not feedback:
            return ModelResponse(parts=[ToolCallPart(tool, arguments, tool_call_id="refusal")])
        part = feedback[-1]
        if name in {"request", "change", "private_request"}:
            assert isinstance(part, RetryPromptPart)
        else:
            assert isinstance(part, ToolReturnPart) and part.outcome == "failed"
        assert "Review changed." in str(part.content)
        return ModelResponse(parts=[TextPart("Corrected request.")])

    agent = Agent(FunctionModel(model), deps_type=RunScope, output_type=[str, *outputs], capabilities=[capability])
    result = await agent.run("Try this.", deps=scope, conversation=Conversation(), run_id=scope.root_run_id)
    assert result.output == "Corrected request."

"""Readable proposals derived from exact SDK requests and authorized definitions."""

from __future__ import annotations

import json

from fastapi import HTTPException
from pydantic import ValidationError
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.messages import ToolCallPart

from ..api_views import AutomationApproval, PendingRequests, PendingToolCall
from ..product_identity import ProductGrant
from .product_automation_tools import CreateRequest, TargetRequest, UpdateRequest, bot_create_request
from .product_automations import AutomationDefinition, ProductAutomationService

PRESENTATION = {
    "automation_create": ("Create this automation?", "Saves paused. It will not run until you enable it."),
    "automation_update": ("Update this automation?", "Saves these instructions and schedules, and pauses future runs. Work already started continues."),
    "automation_enable": ("Enable this automation?", "Starts future scheduled runs using this bot's current settings and accounts. Usage is charged to the bot's creator."),
    "automation_pause": ("Pause this automation?", "Stops future scheduled runs. Work already started continues."),
    "automation_retire": ("Remove this automation?", "Removes future scheduling and keeps its saved history. Work already started continues."),
}


async def proposal(
    service: ProductAutomationService, grant: ProductGrant, bot_id: str, call: PendingToolCall,
) -> AutomationApproval | None:
    if call.tool_name not in PRESENTATION:
        return None
    try:
        args = ToolCallPart(call.tool_name, call.args).args_as_dict()
        # The SDK flattens a tool's sole BaseModel parameter on the wire;
        # persisted older calls may still use the parameter envelope.
        payload = args.get("request", args)
        if call.tool_name == "automation_create":
            definition = bot_create_request(CreateRequest.model_validate(payload), bot_id).definition
        else:
            request = (
                UpdateRequest.model_validate(payload) if call.tool_name == "automation_update"
                else TargetRequest.model_validate(payload)
            )
            # Resolve the name/instructions through current bot authorization,
            # never through a model-supplied label or an unscoped lookup.
            current = await service.preview(grant, request.automation_id, bot_id=bot_id)
            if current["revision"] != request.revision:
                return None
            definition = request.definition if isinstance(request, UpdateRequest) else AutomationDefinition.model_validate(current["definition"])
            if definition.bot_id != bot_id:
                return None
    except (ValidationError, json.JSONDecodeError, HTTPException, ToolFailed):
        # Older or invalid requests remain inspectable without breaking the
        # conversation. Execution still performs its own authority checks.
        return None
    title, effect = PRESENTATION[call.tool_name]
    return AutomationApproval(
        title=title, effect=effect, name=definition.name, prompt=definition.prompt,
        schedules=[trigger.schedule for trigger in definition.triggers if trigger.schedule is not None],
    )


async def present_bot_approvals(
    service: ProductAutomationService, grant: ProductGrant, bot_id: str, pending: PendingRequests,
) -> PendingRequests:
    for call in pending.approvals:
        call.automation_approval = await proposal(service, grant, bot_id, call)
    return pending

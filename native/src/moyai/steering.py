"""Prepare an authenticated correction once, using the ordinary attachment and skill paths."""
from __future__ import annotations

from typing import TYPE_CHECKING

from fastapi import HTTPException
from pydantic_ai.messages import ModelRequest, UserPromptPart
from temporalio.exceptions import ApplicationError

from .contracts import SteeringInput
from .images import hydrate, prompt_content
from .input_identity import identified_prompt
from .skill_invocations import has_invocations

if TYPE_CHECKING:
    from .runtime import Runtime


async def prepare_guidance(runtime: Runtime, parent_id: str, turn_id: str) -> SteeringInput:
    prepared = await runtime.database.prepare_steering(parent_id, turn_id)
    prepared.images = await runtime.database.input_images(turn_id)
    await hydrate(runtime, prepared)
    if has_invocations(prepared.prompt):
        try:
            parent = await runtime.admission.prepare(parent_id)
            prepared.prompt = await runtime.skill_invocations.expand(prepared.prompt, parent.scope, input_turn_id=turn_id)
        except HTTPException as error:
            raise ApplicationError(str(error.detail), type='SkillUnavailable', non_retryable=True) from error
    return prepared


def guidance_request(value: SteeringInput, parent_id: str, *, identify: bool = True) -> ModelRequest:
    content = prompt_content(value.prompt, value.images) or ''
    return ModelRequest(parts=[UserPromptPart(identified_prompt(content, value.turn_id, parent_id) if identify else content)],
                        metadata={'moyai_input_id': value.turn_id, 'moyai_parent_turn_id': parent_id})

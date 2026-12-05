"""Supplementary SDK/Temporal proof; no live model or Modal calls."""

from __future__ import annotations

import asyncio
import json
from typing import ClassVar

import pytest
from pydantic_ai import Agent
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from temporalio import workflow

from moyai.agent import StartupSkills
from moyai.bundled_skills import bundled_skill_catalog
from moyai.context import ContextSource
from moyai.contracts import RunScope


class TeamContextSource(ContextSource):
    name: ClassVar[str] = "test"

    async def render(self, scope: RunScope) -> str:
        return await asyncio.to_thread(lambda: "Connected team context is available.")


def scripted_model(respond):
    async def stream(messages, info):
        for index, part in enumerate(respond(messages, info).parts):
            if isinstance(part, TextPart):
                yield part.content
            elif isinstance(part, ToolCallPart):
                yield {index: DeltaToolCall(
                    name=part.tool_name, json_args=json.dumps(part.args), tool_call_id=part.tool_call_id,
                )}

    return FunctionModel(respond, stream_function=stream)


@pytest.mark.parametrize("old_history", [False, True])
async def test_bundled_catalog_version_preserves_old_workspace_reads(tmp_path, monkeypatch, old_history):
    source = tmp_path / "skills" / "example"
    source.mkdir(parents=True)
    skill = source / "SKILL.md"
    skill.write_text("---\nname: example\ndescription: Packaged description\n---\nPackaged body.\n")
    catalog = bundled_skill_catalog(source.parent, str(source.parent))
    skill.write_text("---\nname: example\ndescription: Computer description\n---\nComputer body.\n")
    marker = []
    monkeypatch.setattr(workflow, "in_workflow", lambda: True)

    def patched(identity):
        marker.append(identity)
        return not old_history

    monkeypatch.setattr(workflow, "patched", patched)

    def respond(messages, info):
        expected = "Computer description" if old_history else "Packaged description"
        assert expected in info.instructions
        return ModelResponse(parts=[TextPart("Selected the compatible catalog.")])

    agent = Agent(
        FunctionModel(respond),
        deps_type=RunScope,
        capabilities=[
            LocalWorkspace(tmp_path),
            StartupSkills(str(source.parent), catalog=catalog),
        ],
    )
    result = await agent.run("Inspect the skill directory.", deps=RunScope(
        session_id="session", turn_id="turn", actor_id="actor", model="test",
    ))
    assert result.output == "Selected the compatible catalog."
    assert marker == ["moyai-bundled-skill-catalog-v1"]

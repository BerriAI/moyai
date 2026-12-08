"""Native-store/Temporal qualification, supplementary to actual-app E2E proof."""

from __future__ import annotations

import pytest
from test_product_connections import bridge as bridge  # noqa: PLC0414 - pytest fixture re-export

from moyai.contracts import NewSession
from moyai.models import User, new_id
from moyai.preferences.settings_models import SettingAutomation
from moyai.security import password_hash


async def member(runtime, *, role="member"):
    async with runtime.database.sessions.begin() as db:
        row = User(
            id=new_id(), username=f"fixture-{new_id()}", display_name="Synthetic member",
            password=password_hash("synthetic-test-password"), role=role,
        )
        db.add(row)
    return row


async def automation(runtime, user, *, paused=False):
    session = await runtime.database.create_session(user, NewSession(visibility="private"))
    async with runtime.database.sessions.begin() as db:
        row = SettingAutomation(
            id=new_id(), owner_id=user.id, owner_auth_version=user.auth_version,
            session_id=session.id, name="Synthetic schedule", prompt=runtime.security.seal("Check test data"),
            model="test", connections="[]", interval_minutes=15, paused=paused, state="ready",
        )
        db.add(row)
    return row


def mcp_connection(**changes):
    return {
        "name": "Synthetic remote MCP", "kind": "mcp", "credential": "",
        "shared": False, "read_only": True, "enabled": True,
        "policy": {"mcp": {"url": "https://mcp.example.test/mcp", "transport": "streamable_http"}},
        **changes,
    }


class MCPPreviewTools:
    def __init__(self, on_list=None, *, authorize=None):
        self.on_list = on_list
        self.authorize = authorize
        self.closed = False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        self.closed = True

    async def list_tools(self):
        from mcp.types import Tool, ToolAnnotations

        if self.authorize:
            await self.authorize()
        if self.on_list:
            await self.on_list()
        return [
            Tool(name="read", description="Read records", inputSchema={"type": "object"},
                 annotations=ToolAnnotations(readOnlyHint=True)),
            Tool(name="write", description=None, inputSchema={"type": "object"},
                 annotations=ToolAnnotations(readOnlyHint=False)),
            Tool(name="unknown", description=None, inputSchema={"type": "object"}),
            Tool(name="delete_repository", description=None, inputSchema={"type": "object"},
                 annotations=ToolAnnotations(readOnlyHint=True)),
        ]


@pytest.mark.parametrize(("recorded", "asked", "scheduled"), [
    # A new turn records only the retirement marker and schedules nothing.
    ({"moyai-settings-skills-retired-v1", "moyai-settings-skills-v1"}, ["moyai-settings-skills-retired-v1"], 0),
    # A turn admitted before the step was retired replays the activity it recorded.
    ({"moyai-settings-skills-v1"}, ["moyai-settings-skills-retired-v1", "moyai-settings-skills-v1"], 1),
    # A turn admitted before Settings existed recorded no step at all.
    (set(), ["moyai-settings-skills-retired-v1", "moyai-settings-skills-v1"], 0),
])
async def test_only_turns_that_recorded_the_saved_skill_step_replay_it(monkeypatch, recorded, asked, scheduled):
    from types import SimpleNamespace

    from moyai.preferences import settings_runtime

    markers, activities = [], []

    def patched(identity):
        markers.append(identity)
        return identity in recorded

    async def execute_activity(name, *_args, **_kwargs):
        activities.append(name)
        return []

    monkeypatch.setattr(settings_runtime.workflow, "in_workflow", lambda: True)
    monkeypatch.setattr(settings_runtime.workflow, "patched", patched)
    monkeypatch.setattr(settings_runtime.workflow, "execute_activity", execute_activity)
    capability = settings_runtime.SettingsSkills(SimpleNamespace())
    assert await capability.for_run(SimpleNamespace(deps=None)) is capability
    assert markers == asked
    assert activities == ["moyai_settings_skill_catalog"] * scheduled

"""The older saved-skill capability, kept only so turns that recorded its step replay.

settings_capability(database) sits alongside the bundled Skills(...), and
SETTINGS_ACTIVITIES is registered in make_worker.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any
from uuid import uuid4

import anyio
from temporalio import activity, workflow
from temporalio.common import RetryPolicy

with workflow.unsafe.imports_passed_through():
    from pydantic_ai import RunContext
    from pydantic_ai.capabilities import AbstractCapability, CombinedCapability

    from ..contracts import RunScope
    from ..database import Database

SETTINGS_WORKER_PREFIX = "moyai-settings-v1-"


def settings_worker_identity() -> str:
    """Pass as Worker(identity=...) only when registering both exported lists."""
    return f"{SETTINGS_WORKER_PREFIX}{uuid4()}"


class SavedSkill(AbstractCapability[RunScope]):
    """A native deferred instruction capability, matching Harness Skills."""

    def __init__(self, row: dict[str, Any]):
        # Distinct IDs preserve bundled names and personal/shared namesakes.
        self.id = f"saved_skill_{row['id'].replace('-', '_')}"
        self.description = f"{row['name']}: {row['description']}".replace("\n", "\n  ")
        self.defer_loading = True
        self.instructions = f"# Skill: {row['name']}\n\n{row['content']}"

    def get_instructions(self) -> str:
        return self.instructions


class SettingsSkills(AbstractCapability[RunScope]):
    id = "moyai_settings_skills"

    def __init__(self, database: Database):
        self.database = database

    async def catalog(self, scope: RunScope) -> list[dict[str, Any]]:
        # The product skill library is the only skill store. Only a turn that recorded this step before
        # it was retired still runs it.
        await self.database.authorize_scope(scope)
        return []

    async def for_run(self, ctx: RunContext[RunScope]) -> AbstractCapability[RunScope]:
        # New turns never schedule the catalog step; that marker is checked first so they record nothing
        # else. A turn admitted earlier replays what it recorded: no step before Settings existed, the
        # activity afterwards. Once no such turn is open, the activity and this replay path can go.
        if not workflow.in_workflow() or workflow.patched("moyai-settings-skills-retired-v1") or (
            not workflow.patched("moyai-settings-skills-v1")
        ):
            return self
        rows: list[dict[str, Any]] | None = None
        # Only this bounded, authority-checked read is shielded. AnyIO's
        # repeated sibling cancellation otherwise spins on Temporal's
        # pending activity handle instead of letting its result settle.
        with anyio.CancelScope(shield=True):
            rows = await workflow.execute_activity(
                "moyai_settings_skill_catalog", ctx.deps,
                result_type=list[dict[str, Any]],
                start_to_close_timeout=timedelta(seconds=30),
                schedule_to_close_timeout=timedelta(minutes=2),
                retry_policy=RetryPolicy(maximum_attempts=3),
            )
        if rows is None:
            raise RuntimeError("Saved skill preparation did not settle.")
        return CombinedCapability([SavedSkill(row) for row in rows]) if rows else self


def settings_capability(database: Database) -> SettingsSkills:
    """Add alongside Skills(...), never replace or shadow the bundled library."""
    return SettingsSkills(database)


@activity.defn(name="moyai_settings_skill_catalog")
async def settings_skill_catalog(scope: RunScope) -> list[dict[str, Any]]:
    from ..runtime import current
    return await SettingsSkills(current().database).catalog(scope)


SETTINGS_ACTIVITIES = [settings_skill_catalog]

"""Workspace-wide availability of optional product features."""
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, StrictBool
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from .models import WorkspaceFeature

FeatureName = Literal["bots", "automations", "github_instructions"]


class WorkspaceFeatures(BaseModel):
    bots: bool
    automations: bool
    github_instructions: bool


class WorkspaceFeatureEdit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    feature: FeatureName
    enabled: StrictBool


async def workspace_features(db: AsyncSession) -> WorkspaceFeatures:
    saved = dict((await db.execute(select(WorkspaceFeature.name, WorkspaceFeature.enabled))).tuples().all())
    return WorkspaceFeatures(bots=saved.get("bots", True), automations=saved.get("automations", True),
                             github_instructions=saved.get("github_instructions", False))


async def set_feature(db: AsyncSession, edit: WorkspaceFeatureEdit) -> WorkspaceFeatures:
    await db.execute(pg_insert(WorkspaceFeature).values(name=edit.feature, enabled=edit.enabled).on_conflict_do_update(
        index_elements=[WorkspaceFeature.name], set_={"enabled": edit.enabled},
    ))
    return await workspace_features(db)


async def feature_enabled(db: AsyncSession, feature: FeatureName) -> bool:
    saved = await db.scalar(select(WorkspaceFeature.enabled).where(WorkspaceFeature.name == feature))
    return saved if saved is not None else feature != "github_instructions"


async def require_feature(db: AsyncSession, feature: FeatureName) -> None:
    if not await feature_enabled(db, feature):
        label = {"bots": "Bots", "automations": "Automations and schedules",
                 "github_instructions": "GitHub repository instructions"}[feature]
        raise HTTPException(403, f"{label} are disabled for this workspace.")

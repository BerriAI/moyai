"""Workspace-wide availability of optional product features."""
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, StrictBool
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from .models import WorkspaceFeature

FeatureName = Literal["bots", "automations"]


class WorkspaceFeatures(BaseModel):
    bots: bool
    automations: bool


class WorkspaceFeatureEdit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    feature: FeatureName
    enabled: StrictBool


async def workspace_features(db: AsyncSession) -> WorkspaceFeatures:
    disabled = set(await db.scalars(select(WorkspaceFeature.name).where(WorkspaceFeature.enabled.is_(False))))
    return WorkspaceFeatures(bots="bots" not in disabled, automations="automations" not in disabled)


async def set_feature(db: AsyncSession, edit: WorkspaceFeatureEdit) -> WorkspaceFeatures:
    insert = pg_insert if db.get_bind().dialect.name == "postgresql" else sqlite_insert
    await db.execute(insert(WorkspaceFeature).values(name=edit.feature, enabled=edit.enabled).on_conflict_do_update(
        index_elements=[WorkspaceFeature.name], set_={"enabled": edit.enabled},
    ))
    return await workspace_features(db)


async def feature_enabled(db: AsyncSession, feature: FeatureName) -> bool:
    return await db.scalar(select(WorkspaceFeature.enabled).where(WorkspaceFeature.name == feature)) is not False


async def require_feature(db: AsyncSession, feature: FeatureName) -> None:
    if not await feature_enabled(db, feature):
        label = "Bots" if feature == "bots" else "Automations and schedules"
        raise HTTPException(403, f"{label} are disabled for this workspace.")

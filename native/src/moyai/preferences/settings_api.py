"""Authenticated Settings over native records, Harness memory and Temporal.

Mount with ``app.include_router(routes(runtime, actor))``. The caller's actor
dependency must enforce the native session/CSRF policy, as in api.create_app.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field, SecretStr
from sqlalchemy import update

from ..billing.workspace_policy import BillingPolicyEdit, BillingPolicyView, change_policy, policy
from ..models import User
from ..private_instructions import individual, preferences_for_user
from ..product_auth import ACCOUNT, ProductUserDirectory, save_account, user_directory
from ..pull_requests import PullRequestService
from ..reporting.analytics_service import report as analytics_report
from ..workspace_features import (
    WorkspaceFeatureEdit,
    WorkspaceFeatures,
    set_feature,
    workspace_features,
)
from .general_preferences import (
    GeneralPreferences,
    general_preferences,
    instruction_revision,
    preference_document,
)
from .settings_views import (
    AnalyticsReport,
    SettingsAccount,
    SettingsAccountList,
)

Scope = Literal["personal", "shared"]
CAPABILITIES = {"create": True, "update": True, "delete": True}
SKILLS_ROOT = Path(__file__).resolve().parents[1] / "resources" / "skills"
if not SKILLS_ROOT.is_dir():
    SKILLS_ROOT = Path(__file__).resolve().parents[3] / "skills"


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class MemoryInput(Input):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=False)
    content: str = Field(max_length=65_536)
    version: str | None = Field(default=None, max_length=200)


class UserInput(Input):
    username: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.@+-]*$", max_length=200)
    display_name: str = Field(min_length=1, max_length=200)
    password: SecretStr = Field(min_length=12, max_length=4096)
    role: Literal["admin", "member"] = "member"
    enabled: bool = True


class UserEdit(Input):
    display_name: str | None = Field(default=None, min_length=1, max_length=200)
    password: SecretStr | None = Field(default=None, min_length=12, max_length=4096)
    role: Literal["admin", "member"] | None = None
    enabled: bool | None = None


def admin(user: User) -> None:
    if not user.enabled or user.role != "admin":
        raise HTTPException(403, "Administrator access is required.")


async def lock_actor(db: Any, user: User) -> None:
    """Hold the current authorization through a mutation's commit."""
    identity = await db.scalar(update(User).where(
        User.id == user.id, User.enabled.is_(True), User.auth_version == user.auth_version,
    ).values(auth_version=User.auth_version).returning(User.id))
    if identity is None:
        raise HTTPException(401, "Your access changed. Sign in again.")


async def analytics(
    runtime: Any, user: User, start: str | None, end: str | None, model: str | None,
    status: str | None, user_id: str | None, limit: int, offset: int, format: str,
    *, preset: str = "7d", export: str = "turns", service: PullRequestService | None = None,
) -> Any:
    return await analytics_report(
        runtime, user, start, end, model, status, user_id, limit, offset, format,
        preset=preset, export=export, service=service,
    )


class SettingsRoute(APIRoute):
    """Validation responses must not echo submitted passwords or secret values."""

    def get_route_handler(self):
        handler = super().get_route_handler()

        async def safe_validation(request):
            try:
                return await handler(request)
            except RequestValidationError as error:
                return JSONResponse(status_code=422, content={"detail": [
                    {key: item[key] for key in ("type", "loc", "msg")} for item in error.errors()
                ]})
        return safe_validation


def routes(runtime: Any, actor: Any) -> APIRouter:
    original_actor = actor
    analytics_pr_service = PullRequestService(runtime)

    async def checked_actor(request: Request, user: User = Depends(original_actor)):
        request.state.settings_actor = user
        return user

    actor = checked_actor

    class RuntimeSettingsRoute(SettingsRoute):
        def get_route_handler(self):
            handler = super().get_route_handler()

            async def checked(request):
                response = await handler(request)
                user = getattr(request.state, "settings_actor", None)
                if user is not None and not getattr(request.state, "settings_self_auth_change", False):
                    fresh = await runtime.database.user(user.id)
                    if fresh.auth_version != user.auth_version:
                        raise HTTPException(401, "Your access changed. Sign in again.")
                return response
            return checked

    router = APIRouter(prefix="/api/settings", tags=["settings"], route_class=RuntimeSettingsRoute)

    @router.get("/features", operation_id="getWorkspaceFeatures")
    async def features(user: User = Depends(actor)) -> WorkspaceFeatures:
        async with runtime.database.sessions() as db:
            return await workspace_features(db)

    @router.patch("/admin/features", operation_id="updateWorkspaceFeature")
    async def change_feature(body: WorkspaceFeatureEdit, user: User = Depends(actor)) -> WorkspaceFeatures:
        admin(user)
        async with runtime.database.sessions.begin() as db:
            # Serialize the switch with native admissions and canonical schedule dispatch.
            # Take the exclusive writer before checking the actor's shared product grant.
            if runtime.product_automations is not None:
                await runtime.product_automations._writer(db)
            await runtime.database._actor_product_grant(db, user)
            await lock_actor(db, user)
            admin(await db.get(User, user.id))
            return await set_feature(db, body)

    @router.get("/admin/billing", operation_id="getWorkspaceBillingPolicy")
    async def read_billing_policy(user: User = Depends(actor)) -> BillingPolicyView:
        admin(user)
        async with runtime.database.sessions() as db:
            return await policy(db)

    @router.put("/admin/billing", operation_id="updateWorkspaceBillingPolicy")
    async def write_billing_policy(body: BillingPolicyEdit, user: User = Depends(actor)) -> BillingPolicyView:
        admin(user)
        async with runtime.database.sessions.begin() as db:
            await runtime.database._actor_product_grant(db, user)
            await lock_actor(db, user)
            admin(await db.get(User, user.id))
            return await change_policy(db, body, user)

    @router.get("/general", operation_id="getSettingsGeneral")
    async def general(user: User = Depends(actor)) -> GeneralPreferences:
        return await preferences_for_user(runtime.database, user)

    @router.patch("/general", operation_id="updateSettingsGeneral")
    async def update_general(body: GeneralPreferences, user: User = Depends(actor)) -> GeneralPreferences:
        async with runtime.database.sessions.begin() as db:
            allowed = await individual(runtime.database, db, user)
            await lock_actor(db, user)
            row = await db.get(User, user.id)
            document = preference_document(row.preferences)
            patch = body.model_dump(exclude_unset=True)
            if "personal_instructions" in patch:
                if not allowed:
                    raise HTTPException(403, "Personal instructions require an individual sign-in.")
                if "personal_instructions_revision" not in patch:
                    raise HTTPException(422, "Include the saved personal instructions revision.")
                revision = instruction_revision(row.preferences)
                if body.personal_instructions_revision != revision:
                    raise HTTPException(409, "Personal instructions changed elsewhere. Reload saved instructions before saving.")
                text = body.personal_instructions.strip()
                document["private_instructions"] = {
                    "revision": revision + 1,
                    "sealed": runtime.security.seal({"owner_id": row.id, "text": text}) if text else "",
                }
            elif "personal_instructions_revision" in patch:
                raise HTTPException(422, "A revision requires personal instructions.")
            patch.pop("personal_instructions", None)
            patch.pop("personal_instructions_revision", None)
            current = document.get("general", {})
            document["general"] = {
                **(current if isinstance(current, dict) else {}),
                **patch,
            }
            row.preferences = json.dumps(document)
            return GeneralPreferences.model_validate(general_preferences(
                row.preferences, security=runtime.security if allowed else None,
                owner_id=row.id if allowed else None,
            ))

    # Product mode answers these settings routes from the product services, so
    # each path has one handler and one documented contract for both modes.

    @router.get("/users", operation_id="listSettingsUsers")
    async def users(user: User = Depends(actor)) -> SettingsAccountList | ProductUserDirectory:
        if user.role != "admin":
            raise HTTPException(403, "An organization administrator must perform this action.")
        return await user_directory(runtime)

    @router.post("/users", status_code=201, operation_id="createSettingsUser")
    async def create_user(body: UserInput, request: Request, user: User = Depends(actor)) -> SettingsAccount:
        return await save_account(
            runtime, user, request, body.username, display_name=body.display_name,
            password=body.password.get_secret_value(), role=body.role, enabled=body.enabled, create=True,
        )

    @router.patch("/users/{identity}", operation_id="updateSettingsUser")
    async def edit_user(identity: str, body: UserEdit, request: Request, user: User = Depends(actor)) -> SettingsAccount:
        if not identity.startswith(ACCOUNT):
            raise HTTPException(409, "Manage this account through organization sign-in and product roles.")
        return await save_account(
            runtime, user, request, identity.removeprefix(ACCOUNT), display_name=body.display_name,
            password=body.password.get_secret_value() if body.password else None, role=body.role, enabled=body.enabled,
        )

    @router.delete("/users/{identity}", operation_id="deleteSettingsUser")
    async def delete_user(identity: str, request: Request, user: User = Depends(actor)) -> SettingsAccount:
        if not identity.startswith(ACCOUNT):
            raise HTTPException(409, "Manage this account through organization sign-in and product roles.")
        return await save_account(runtime, user, request, identity.removeprefix(ACCOUNT), enabled=False)

    # format=csv returns a text/csv download (a Response, which bypasses the model).
    csv_download: dict[int | str, dict[str, Any]] = {200: {"content": {"text/csv": {}}}}

    @router.get(
        "/performance", operation_id="getSettingsPerformance", response_model=AnalyticsReport,
        responses=csv_download,
    )
    async def report(
        start: str | None = None, end: str | None = None,
        model: str | None = Query(default=None, max_length=200),
        status: str | None = Query(default=None, max_length=30),
        user_id: str | None = Query(default=None, max_length=512),
        limit: int = Query(default=100, ge=1, le=1000), offset: int = Query(default=0, ge=0),
        format: Literal["json", "csv"] = "json",
        preset: Literal["24h", "7d", "30d", "custom"] = "7d",
        export: Literal["turns", "users", "daily", "models"] = "turns", user: User = Depends(actor),
    ):
        return await analytics(
            runtime, user, start, end, model, status, user_id, limit, offset, format,
            preset=preset, export=export, service=analytics_pr_service,
        )

    return router

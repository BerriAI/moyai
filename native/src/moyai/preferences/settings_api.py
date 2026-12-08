"""Authenticated Settings over native records, Harness memory and Temporal.

Mount with ``app.include_router(routes(runtime, actor))``. The caller's actor
dependency must enforce the native session/CSRF policy, as in api.create_app.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Literal

import yaml
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field, SecretStr, TypeAdapter
from pydantic_ai_harness.memory import MemoryConflictError
from sqlalchemy import or_, select, update
from sqlalchemy.exc import IntegrityError

from ..billing.workspace_policy import BillingPolicyEdit, BillingPolicyView, change_policy, policy
from ..contracts import PreparedTurn, RunScope
from ..models import Turn, User, now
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
from .settings_models import SettingSecret, SettingSkill
from .settings_views import (
    AnalyticsReport,
    SettingsAccount,
    SettingsAccountList,
    SettingsDeleted,
    SettingsMemoryList,
    SettingsMemoryWrite,
    SettingsSecret,
    SettingsSkill,
    SettingsSkillList,
)

Scope = Literal["personal", "shared"]
CAPABILITIES = {"create": True, "update": True, "delete": True}
SKILLS_ROOT = Path(__file__).resolve().parents[1] / "resources" / "skills"
if not SKILLS_ROOT.is_dir():
    SKILLS_ROOT = Path(__file__).resolve().parents[3] / "skills"


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class SkillInput(Input):
    name: str = Field(pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$", max_length=64)
    description: str = Field(min_length=1, max_length=1024)
    content: str = Field(min_length=1, max_length=65_536)
    scope: Scope = "personal"
    enabled: bool = True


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


def scope_key(scope: Scope, user: User) -> str:
    if scope == "shared":
        admin(user)
        return "shared"
    return user.id


def accessible(model: Any, user: User):
    return or_(model.scope_key == user.id, model.scope_key == "shared")


def can_edit(row: Any, user: User) -> bool:
    return user.role == "admin" if row.scope_key == "shared" else row.owner_id == user.id


async def resource(db: Any, model: Any, identity: str, user: User) -> Any:
    await db.execute(update(model).where(
        model.id == identity, accessible(model, user),
    ).values(scope_key=model.scope_key))
    row = await db.get(model, identity)
    if row is None or (row.scope_key != "shared" and row.owner_id != user.id):
        raise HTTPException(404, "Resource not found.")
    if not can_edit(row, user):
        raise HTTPException(403, "Only administrators can change shared resources.")
    return row


async def lock_actor(db: Any, user: User) -> None:
    """Hold the current authorization through a mutation's commit."""
    identity = await db.scalar(update(User).where(
        User.id == user.id, User.enabled.is_(True), User.auth_version == user.auth_version,
    ).values(auth_version=User.auth_version).returning(User.id))
    if identity is None:
        raise HTTPException(401, "Your access changed. Sign in again.")


def secret_view(row: SettingSecret | SettingSkill, user: User) -> SettingsSecret:
    return SettingsSecret(
        id=row.id, name=row.name, description=row.description,
        scope="shared" if row.scope_key == "shared" else "personal",
        editable=can_edit(row, user), updated_at=row.updated_at,
    )


def skill_view(runtime: Any, row: SettingSkill, user: User) -> SettingsSkill:
    return SettingsSkill(
        **secret_view(row, user).model_dump(), content=runtime.security.unseal(row.content).decode(),
        enabled=row.enabled,
    )


def bundled_skills() -> list[dict[str, Any]]:
    rows = []
    for path in sorted(SKILLS_ROOT.glob("*/SKILL.md")):
        text = path.read_text()
        sections = text.split("---", 2)
        meta = yaml.safe_load(sections[1]) if len(sections) == 3 and not sections[0].strip() else {}
        meta = meta if isinstance(meta, dict) else {}
        name = str(meta.get("name") or path.parent.name)
        rows.append({
            "id": f"bundled:{name}", "name": name, "description": str(meta.get("description") or ""),
            "content": sections[2].strip() if len(sections) == 3 else text,
            "scope": "bundled", "enabled": True, "editable": False, "updated_at": None,
        })
    return rows


async def memory_namespaces(runtime: Any, user: User) -> list[dict[str, str]]:
    default = RunScope("", "", user.id, runtime.settings.default_model).memory_namespace
    scopes = {default: "Personal · no connected accounts"}
    # Prepared native scopes are server-authored. Never accept caller-supplied
    # prefixes, and never enumerate memory belonging to another actor.
    async with runtime.database.sessions() as db:
        preparations = await db.scalars(select(Turn.preparation).where(
            Turn.actor_id == user.id, Turn.preparation.is_not(None),
        ).distinct())
        for serialized in preparations:
            scope = TypeAdapter(PreparedTurn).validate_json(runtime.security.unseal(serialized)).scope
            if scope.actor_id == user.id:
                namespace = scope.memory_namespace
                label = f"{scope.surface} · {scope.visibility} · {len(scope.grants)} connected accounts"
                scopes.setdefault(namespace, label)
    return [{"id": key, "label": label} for key, label in scopes.items()]


async def memory_path(runtime: Any, user: User, namespace: str | None, path: str) -> tuple[str, str]:
    scopes = await memory_namespaces(runtime, user)
    namespace = namespace or scopes[0]["id"]
    if namespace not in {scope["id"] for scope in scopes}:
        raise HTTPException(404, "Memory namespace not found.")
    if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,199}\.md", path) or ".." in path:
        raise HTTPException(422, "Use a Markdown filename without directory segments.")
    return namespace, f"{namespace}/main/{path}"


async def analytics(
    runtime: Any, user: User, start: str | None, end: str | None, model: str | None,
    status: str | None, user_id: str | None, limit: int, offset: int, format: str,
    *, preset: str = "7d", export: str = "turns", service: PullRequestService | None = None,
    unified_billing: bool = False,
) -> Any:
    return await analytics_report(
        runtime, user, start, end, model, status, user_id, limit, offset, format,
        preset=preset, export=export, service=service,
        billing=getattr(runtime, "product_billing", None) if unified_billing else None,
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

    def capabilities(user: User) -> dict[str, Any]:
        return {
            "skills": {**CAPABILITIES, "shared": user.role == "admin"},
            "memory": dict(CAPABILITIES),
            "secrets": {**CAPABILITIES, "shared": user.role == "admin", "agent_access": False},
            "automations": {**CAPABILITIES, "run": False, "execution_backend": "temporal"},
            "users": user.role == "admin", "performance": user.role == "admin", "usage": user.role == "admin",
        }

    @router.get("/skills", operation_id="listSettingsSkills")
    async def skills(user: User = Depends(actor)) -> SettingsSkillList:
        async with runtime.database.sessions() as db:
            rows = await db.scalars(select(SettingSkill).where(accessible(SettingSkill, user)).order_by(
                SettingSkill.name,
            ))
            return SettingsSkillList.model_validate({
                "skills": [*bundled_skills(), *(skill_view(runtime, row, user) for row in rows)],
                "capabilities": capabilities(user)["skills"],
            })

    @router.post("/skills", status_code=201, operation_id="createSettingsSkill")
    async def create_skill(body: SkillInput, user: User = Depends(actor)) -> SettingsSkill:
        key = scope_key(body.scope, user)
        try:
            async with runtime.database.sessions.begin() as db:
                await lock_actor(db, user)
                row = SettingSkill(
                    owner_id=user.id, scope_key=key, name=body.name, description=body.description,
                    content=runtime.security.seal(body.content), enabled=body.enabled,
                )
                db.add(row)
                await db.flush()
                result = skill_view(runtime, row, user)
            return result
        except IntegrityError:
            raise HTTPException(409, "A skill with this name already exists in that scope.") from None

    @router.patch("/skills/{identity}", operation_id="updateSettingsSkill")
    async def edit_skill(identity: str, body: SkillInput, user: User = Depends(actor)) -> SettingsSkill:
        key = scope_key(body.scope, user)
        try:
            async with runtime.database.sessions.begin() as db:
                await lock_actor(db, user)
                row = await resource(db, SettingSkill, identity, user)
                row.name, row.description, row.content = body.name, body.description, runtime.security.seal(body.content)
                row.scope_key, row.enabled, row.updated_at = key, body.enabled, now()
                # Moving a shared record to personal explicitly transfers its ownership.
                row.owner_id = user.id
                await db.flush()
                return skill_view(runtime, row, user)
        except IntegrityError:
            raise HTTPException(409, "A skill with this name already exists in that scope.") from None

    @router.delete("/skills/{identity}", operation_id="deleteSettingsSkill")
    async def delete_skill(identity: str, user: User = Depends(actor)) -> SettingsDeleted:
        async with runtime.database.sessions.begin() as db:
            await lock_actor(db, user)
            await db.delete(await resource(db, SettingSkill, identity, user))
        return SettingsDeleted(deleted=True)

    # Product mode answers these settings routes from the product services, so
    # each path has one handler and one documented contract for both modes.

    @router.get("/memory", operation_id="listSettingsMemory")
    async def memory(namespace: str | None = None, user: User = Depends(actor)) -> SettingsMemoryList:
        scopes = await memory_namespaces(runtime, user)
        namespace, _ = await memory_path(runtime, user, namespace, "MEMORY.md")
        prefix = f"{namespace}/main/"
        paths = await runtime.stores.memory.list_paths(prefix, limit=1001)
        rows = []
        for path in paths[:1000]:
            value = await runtime.stores.memory.read(path, max_chars=65_536)
            if value:
                rows.append({"namespace": namespace, "path": path[len(prefix):], "content": value.content,
                             "version": value.version, "truncated": value.truncated})
        return SettingsMemoryList.model_validate({
            "memories": rows, "namespaces": scopes, "default_namespace": scopes[0]["id"],
            "namespace": namespace, "truncated": len(paths) > 1000,
            "capabilities": capabilities(user)["memory"],
        })

    @router.put("/memory", operation_id="writeSettingsMemory")
    async def write_memory(body: MemoryInput, path: str = "MEMORY.md", namespace: str | None = None,
                           user: User = Depends(actor)) -> SettingsMemoryWrite:
        namespace, store_path = await memory_path(runtime, user, namespace, path)
        try:
            async with runtime.database.sessions.begin() as db:
                await lock_actor(db, user)
                result = await runtime.stores.memory.write(store_path, body.content, expected_version=body.version)
        except MemoryConflictError:
            raise HTTPException(409, "Memory changed. Reload before saving.") from None
        return SettingsMemoryWrite(namespace=namespace, path=path, content=body.content, version=result.version)

    @router.delete("/memory", operation_id="deleteSettingsMemory")
    async def delete_memory(path: str, namespace: str | None = None, version: str | None = None,
                            user: User = Depends(actor)) -> SettingsDeleted:
        _, store_path = await memory_path(runtime, user, namespace, path)
        try:
            async with runtime.database.sessions.begin() as db:
                await lock_actor(db, user)
                await runtime.stores.memory.delete(store_path, expected_version=version)
        except MemoryConflictError:
            raise HTTPException(409, "Memory changed. Reload before deleting.") from None
        return SettingsDeleted(deleted=True)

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
        "/usage", operation_id="getSettingsUsage", response_model=AnalyticsReport,
        responses=csv_download,
    )
    @router.get(
        "/performance", operation_id="getSettingsPerformance", response_model=AnalyticsReport,
        responses=csv_download,
    )
    async def report(
        request: Request,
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
            unified_billing=request.url.path == "/api/settings/usage",
        )

    return router

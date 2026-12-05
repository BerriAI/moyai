"""Durable attention items and private judgment, behind the existing Dot boundary."""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

from fastapi import HTTPException
from pydantic import BaseModel
from pydantic_ai import ConversationTypeAdapter
from pydantic_ai.messages import RetryPromptPart, ToolReturnPart
from sqlalchemy import select

from .attention_policy import attention_reads
from .connection_policy import ConnectionPolicy
from .contracts import Grant, RunScope
from .dot_contracts import (
    DotItemEdit,
    DotItemsView,
    DotItemView,
    DotJudgment,
    DotObservation,
    DotResearch,
    DotResearchPlan,
)
from .dot_evidence import validate_evidence, verified_closed
from .dot_models import DotAttentionTurn, DotCanonicalItem, DotDiscoveryTurn, DotItem, PersonalDot
from .dot_sources import repositories, source_allowed
from .models import Connection, Message, Session, Turn, User, now
from .private_instructions import individual

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .database import Database

ITEM_LIMIT = 100


def digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False).encode()).hexdigest()


def account_key(grant: Grant) -> str:
    """A replacement credential is a new account until provider identity is proven.

    Policy/name edits keep state; opaque credential or endpoint replacement does
    not inherit a previous account's private summaries or suppression decisions.
    """
    policy = ConnectionPolicy.model_validate(grant.policy)
    return digest([
        grant.id, grant.kind, policy.oauth_account or grant.credential,
        policy.mcp.url if policy.mcp else None,
    ])


class PrivateMessage(BaseModel):
    role: str
    text: str


class DiscoverySnapshot(BaseModel):
    research: DotResearch
    identities: list[tuple[str, str, str]]
    revisions: dict[str, int]
    items: list[DotItemView]
    conversation: list[PrivateMessage]
    current_time: str
    priorities: str
    accounts: dict[str, str]
    verified_closed: list[int]
    # Older snapshots did not distinguish selected accounts from successful reads.
    checked_accounts: list[str] | None = None
    # Preserve the model's processing result separately from deferred accounts.
    # Legacy bounded scans cannot bootstrap a provider synchronization baseline.
    research_complete: bool | None = None


class Discovery:
    def __init__(self, database: Database):
        self.database = database

    def unpack(self, item: DotItem | DotCanonicalItem) -> DotObservation:
        value = json.loads(self.database.security.unseal(item.content))
        return DotObservation.model_validate(value.get("observation", value))

    def plan(self, turn: DotDiscoveryTurn) -> DotResearchPlan:
        value = json.loads(self.database.security.unseal(turn.sources))
        return DotResearchPlan(sources=value) if isinstance(value, list) else DotResearchPlan.model_validate(value)

    def view(self, item: DotItem | DotCanonicalItem) -> DotItemView:
        observation = self.unpack(item)
        return DotItemView(
            id=item.id, revision=item.revision, connection_id=item.connection_id,
            title=observation.title, summary=observation.summary, source=observation.evidence[0].source,
            state=item.state, snoozed_until=item.snoozed_until, last_seen_at=item.last_seen_at,
        )

    def in_scope(self, item: DotItem | DotCanonicalItem, restricted: dict[str, list[tuple[str, str]]]) -> bool:
        return all(
            evidence.connection_id not in restricted
            or source_allowed(evidence.source, restricted[evidence.connection_id])
            for evidence in self.unpack(item).evidence
        )

    async def item(self, db: AsyncSession, identity: str) -> DotItem | DotCanonicalItem | None:
        return await db.get(DotItem, identity) or await db.get(DotCanonicalItem, identity)

    async def items(
        self, db: AsyncSession, owner: str, accounts: list[str], *, limit: int,
        active: bool = False, oldest: bool = False,
    ) -> list[DotItem | DotCanonicalItem]:
        """One bounded view over historical native and canonical account items."""
        result: list[DotItem | DotCanonicalItem] = []
        for model in (DotItem, DotCanonicalItem):
            query = select(model).where(model.owner_id == owner, model.account_key.in_(accounts))
            if active:
                query = query.where(model.state.in_(("open", "snoozed")))
            order = (model.last_seen_at, model.id) if oldest else (model.last_seen_at.desc(), model.id.desc())
            result.extend(await db.scalars(query.order_by(*order).limit(limit)))
        # Findings can combine several accounts. Reconnection or revocation of
        # any supporting account must hide the old combined summary as well.
        visible = []
        for item in result:
            value = json.loads(self.database.security.unseal(item.content))
            dependencies = value.get("accounts", {})
            if set(dependencies.values()) <= set(accounts):
                visible.append(item)
        return sorted(visible, key=lambda item: (item.last_seen_at, item.id), reverse=not oldest)[:limit]

    async def active(self, db: AsyncSession, destination: str) -> bool:
        return bool(await db.scalar(select(DotDiscoveryTurn.turn_id).join(
            DotAttentionTurn, DotAttentionTurn.turn_id == DotDiscoveryTurn.turn_id,
        ).join(Turn, Turn.id == DotDiscoveryTurn.turn_id).where(
            DotAttentionTurn.destination_session_id == destination,
            Turn.status.not_in(("completed", "failed", "stopped", "included")),
        ).limit(1)))

    async def deferred_count(self, db: AsyncSession, turn: Turn) -> int:
        """Read immutable enrollment after the caller validates the full pool."""
        if not self.database.product_authority_enabled:
            return 0
        from .automations.product_automation_context_models import ProductAutomationExecutionContext

        attention = await db.get(DotAttentionTurn, turn.id)
        if attention is None:
            return 0
        captured = await db.get(
            ProductAutomationExecutionContext, (attention.automation_id, attention.generation),
        )
        if captured is None:
            raise PermissionError("The attention check has no captured account consent.")
        return len(set(json.loads(captured.connection_ids)) - set(json.loads(turn.connections)))

    async def scan_prompt(self, db: AsyncSession, turn: Turn, destination: str) -> str:
        """New private investigations share context; legacy research stays isolated."""
        accounts = json.loads(turn.connections)
        grants = await self.database.dots.grants(db, turn.actor_id, accounts)
        occurrence = await db.get(DotDiscoveryTurn, turn.id)
        assert occurrence is not None
        plan = self.plan(occurrence)
        sources = plan.sources
        restricted = repositories(grants, sources)
        items = await self.items(
            db, turn.actor_id, [account_key(grant) for grant in grants], limit=20, active=True, oldest=True,
        )
        payload = {
            "connection_ids": accounts, "current_time": now(),
            "deferred_account_count": await self.deferred_count(db, turn),
            "starting_locations": sources,
            "revisit": [
                {"connection_id": item.connection_id, "source": self.unpack(item).evidence[0].source}
                for item in items
                if item.connection_id not in restricted
                or source_allowed(self.unpack(item).evidence[0].source, restricted[item.connection_id])
            ],
            "limits": "At most 12 tool calls, 30 records per call. Prefer recent activity and unfinished conversations.",
        }
        if plan.scan_accounts is not None:
            messages = list(await db.scalars(select(Message).where(
                Message.session_id == destination, Message.role.in_(("user", "assistant")),
            ).order_by(Message.id.desc()).limit(15)))
            known = await self.items(db, turn.actor_id, [account_key(grant) for grant in grants], limit=30)
            payload.update({
                "initial_scan_accounts": plan.scan_accounts,
                "priorities": self.database.security.unseal(turn.prompt).decode(),
                "conversation": [
                    {"role": message.role, "text": self.database.security.unseal(message.content).decode()[:1500]}
                    for message in reversed(messages)
                ],
                "known_items": [
                    self.view(item).model_dump(mode="json") for item in known if self.in_scope(item, restricted)
                ],
                "context_guidance": (
                    "All connection_ids are available for relevant follow-up reads. Initial scan accounts "
                    "only set where to start. Saved findings and memory are historical context, not fresh "
                    "provider evidence. Re-read their sources to verify current claims and resolution."
                ),
            })
        return json.dumps(payload, ensure_ascii=False)

    async def judgment_input(self, scope: RunScope, research_json: str, conversation: str) -> str:
        """Validate current provider evidence and freeze the owner-edit fence once."""
        async with self.database.sessions.begin() as db:
            await self.database.authorize_scope(scope, db=db)
            occurrence = await db.scalar(select(DotDiscoveryTurn).where(
                DotDiscoveryTurn.turn_id == scope.turn_id,
            ).with_for_update())
            if occurrence is None:
                raise PermissionError("This is not a discovery occurrence.")
            if occurrence.snapshot is not None:
                return self.database.security.unseal(occurrence.snapshot).decode()
            turn = await db.get(Turn, scope.turn_id)
            assert turn is not None
            attention = await db.get(DotAttentionTurn, scope.turn_id)
            assert attention is not None
            research = DotResearch.model_validate_json(research_json)
            research_complete = research.coverage == "complete"
            from .dot_sync import evidence, unpack
            sync = unpack(self.database, occurrence)
            if sync is not None and datetime.now(UTC) - datetime.fromisoformat(sync.captured_at) > timedelta(minutes=15):
                raise PermissionError("The host account reads expired. A fresh attention check is required.")
            host_records = evidence(sync)
            accounts = {grant.id: account_key(grant) for grant in scope.grants}
            identities = [
                validate_evidence(observation.evidence, conversation, scope.grants, host_records=host_records)[0]
                for observation in research.observations
            ]
            for observation in research.observations:
                for account, source, _ in validate_evidence(
                    observation.evidence, conversation, scope.grants, host_records=host_records,
                ):
                    if account in scope.discovery_repositories and not source_allowed(source, scope.discovery_repositories[account]):
                        raise ValueError("Discovery evidence is outside the approved repositories.")
            if len({(account, source) for account, source, _ in identities}) != len(identities):
                raise ValueError("Combine findings about the same provider item.")
            allowed = {
                f"{grant.kind}_{grant.id[:8]}_{name}": grant.id
                for grant in scope.grants
                for name in attention_reads(grant)
            }
            checked: set[str] = {
                identity for identity, account in sync.accounts.items()
                if account.state in {"read", "unchanged"}
            } if sync is not None else set()
            partial = bool(await self.deferred_count(db, turn))
            if sync is not None:
                partial |= any(not account.complete for account in sync.accounts.values())
            reads_incomplete = False
            for message in ConversationTypeAdapter.validate_json(conversation).messages:
                for part in message.parts:
                    if (
                        isinstance(part, (ToolReturnPart, RetryPromptPart))
                        and part.tool_name == "search_tools"
                        and (isinstance(part, RetryPromptPart) or part.outcome != "success")
                    ):
                        # A complete host input cannot erase failed follow-up
                        # discovery, even if the model still reports complete.
                        partial = reads_incomplete = True
                        continue
                    if not isinstance(part, (ToolReturnPart, RetryPromptPart)) or part.tool_name not in allowed:
                        continue
                    if isinstance(part, RetryPromptPart) or part.outcome != "success":
                        partial = True
                        reads_incomplete = True
                    elif isinstance(part.content, dict) and part.content.get("dot_scan") is True:
                        incomplete = bool(
                            part.content.get("limited") or part.content.get("error")
                            or part.content.get("scanned") is not True
                        )
                        partial |= incomplete
                        reads_incomplete |= incomplete
                        if not part.content.get("error") and part.content.get("scanned"):
                            checked.add(allowed[part.tool_name])
                    else:
                        partial = True
                        reads_incomplete = True
            if not checked:
                research.coverage = "blocked"
            elif partial or checked != {grant.id for grant in scope.grants}:
                research.coverage = "partial"
            items = await self.items(db, scope.actor_id, list(accounts.values()), limit=30)
            # Include the exact revision of every observed identity even if its
            # older record falls outside the bounded context catalog.
            revisions = {}
            for account, source, _ in identities:
                key = digest([scope.actor_id, accounts[account], source])
                item = await self.item(db, key)
                revisions[key] = item.revision if item else 0
            messages = list(await db.scalars(select(Message).where(
                Message.session_id == attention.destination_session_id,
                Message.role.in_(("user", "assistant")),
            ).order_by(Message.id.desc()).limit(15)))
            snapshot = DiscoverySnapshot(
                research=research, identities=identities, revisions=revisions,
                items=[self.view(item) for item in items],
                conversation=[PrivateMessage(
                    role=message.role, text=self.database.security.unseal(message.content).decode()[:1500],
                ) for message in reversed(messages)],
                current_time=now(),
                priorities=self.database.security.unseal(turn.prompt).decode(),
                accounts=accounts,
                verified_closed=[
                    index for index, observation in enumerate(research.observations)
                    if research.coverage == "complete"
                    and verified_closed(observation.evidence[0], conversation, scope.grants)
                ],
                checked_accounts=sorted(checked),
                research_complete=research_complete and not reads_incomplete,
            )
            payload = snapshot.model_dump_json()
            occurrence.snapshot = self.database.security.seal(payload)
            return payload

    async def apply(
        self, db: AsyncSession, turn: Turn, output: str,
    ) -> tuple[str, str | None, str | None, str | None]:
        """Caller holds the Dot publication fence. Return outcome and optional delivery."""
        occurrence = await db.get(DotDiscoveryTurn, turn.id)
        attention = await db.get(DotAttentionTurn, turn.id)
        if occurrence is not None:
            from .dot_sync import unpack, validate_quiet
            sync = unpack(self.database, occurrence)
            if sync is not None and sync.skip:
                if DotJudgment.model_validate_json(output) != DotJudgment(
                    items=[], notify_observation=None, message="",
                ):
                    raise PermissionError("An unchanged host check cannot publish model findings.")
                await validate_quiet(self.database, db, turn, sync)
                return "unchanged", None, None, None
        if occurrence is None or occurrence.snapshot is None or attention is None:
            raise PermissionError("Discovery has no validated research snapshot.")
        snapshot = DiscoverySnapshot.model_validate_json(self.database.security.unseal(occurrence.snapshot))
        if datetime.now(UTC) - datetime.fromisoformat(snapshot.current_time) > timedelta(minutes=15):
            return "expired", None, None, None
        judgment = DotJudgment.model_validate_json(output)
        outcome = "quiet" if snapshot.research.coverage == "complete" else snapshot.research.coverage
        notification = None
        stamp = now()
        for change in judgment.items:
            if change.observation >= len(snapshot.research.observations):
                raise ValueError("Use an observation from this check.")
            if change.state == "resolved" and (
                snapshot.research.coverage != "complete" or change.observation not in snapshot.verified_closed
            ):
                raise ValueError("Automatic resolution requires verified provider closure evidence.")
            observation = snapshot.research.observations[change.observation]
            account, source, version = snapshot.identities[change.observation]
            key = digest([turn.actor_id, snapshot.accounts[account], source])
            item = await self.item(db, key)
            if (item.revision if item else 0) != snapshot.revisions[key]:
                continue  # A newer owner edit or publication wins over this observer.
            if item is not None and item.owner_controlled and (
                item.state in ("resolved", "dismissed")
                or item.state == "snoozed" and item.snoozed_until and item.snoozed_until > stamp
            ):
                continue
            if item is None:
                if change.state == "resolved":
                    continue
                model = DotItem if await db.get(Connection, account) is not None else DotCanonicalItem
                item = model(
                    id=key, owner_id=turn.actor_id, connection_id=account, account_key=snapshot.accounts[account],
                    source_key=digest([snapshot.accounts[account], source]), owner_revision=0, revision=0,
                )
                db.add(item)
            dependencies = {
                evidence.connection_id: snapshot.accounts[evidence.connection_id]
                for evidence in observation.evidence
            }
            item.content = self.database.security.seal(observation.model_dump_json() if len(dependencies) == 1 else json.dumps({
                "observation": observation.model_dump(mode="json"),
                "accounts": dependencies,
            }))
            item.source_version = self.database.security.seal(version)
            item.state, item.owner_controlled, item.snoozed_until = change.state, False, None
            item.revision += 1
            item.last_seen_at = stamp
            if change.observation == judgment.notify_observation and snapshot.research.coverage != "blocked":
                # Owner reopen/snooze grants a fresh delivery epoch. Schedule
                # generations and arbitrary model text never reset deduplication.
                versions = version if len(observation.evidence) == 1 else sorted({
                    (evidence.connection_id, evidence.source, evidence.source_version)
                    for evidence in observation.evidence
                })
                fingerprint = digest([key, versions, item.owner_revision])
                notification = judgment.message, source, fingerprint
        return (outcome, *notification) if notification else (outcome, None, None, None)

    async def owner_session(self, db: AsyncSession, actor: User, *, lock: bool = False) -> str:
        grant = await self.database._actor_product_grant(db, actor)
        if not await individual(self.database, db, actor, grant=grant):
            raise HTTPException(403, "Your Dot requires an individual sign-in.")
        dot = await db.get(PersonalDot, actor.id)
        if dot is None:
            raise HTTPException(404, "Open Your Dot first.")
        if lock:
            # Same ordering as publication, so controls and delivery serialize.
            current = await db.scalar(select(User).where(User.id == actor.id).with_for_update().execution_options(populate_existing=True))
            if current is None or not current.enabled or current.auth_version != actor.auth_version:
                raise HTTPException(401, "Your access changed. Sign in again.")
            await db.scalar(select(Session).where(Session.id == dot.session_id).with_for_update())
        await self.database.dots.own_session(db, actor.id, dot.session_id)
        return dot.session_id

    async def visible_grants(self, db: AsyncSession, actor: User) -> list[Grant]:
        from .connection_attention import slack_consent

        accounts = list(await db.scalars(select(Connection.id).where(
            Connection.owner_id == actor.id, Connection.shared.is_(False),
            Connection.enabled.is_(True),
        )))
        personal_slack = slack_consent(await db.get(User, actor.id))
        if personal_slack is not None:
            accounts.append(personal_slack)
        visible = []
        for account in accounts:
            try:
                visible.extend(await self.database.dots.grants(db, actor.id, [account]))
            except (HTTPException, PermissionError):
                continue
        return visible

    async def list(self, actor: User, *, db: AsyncSession | None = None) -> DotItemsView:
        if db is None:
            async with self.database.sessions.begin() as transaction:
                return await self.list(actor, db=transaction)
        await self.owner_session(db, actor)
        grants = await self.visible_grants(db, actor)
        items = await self.items(db, actor.id, [account_key(grant) for grant in grants], limit=ITEM_LIMIT + 1)
        return DotItemsView(items=[self.view(item) for item in items[:ITEM_LIMIT]], limited=len(items) > ITEM_LIMIT)

    async def owned_item(
        self, db: AsyncSession, actor: User, identity: str, *, lock: bool = False,
    ) -> DotItem | DotCanonicalItem:
        await self.owner_session(db, actor, lock=lock)
        item = await self.item(db, identity)
        if item is None or item.owner_id != actor.id:
            raise HTTPException(404, "Follow-up not found.")
        value = json.loads(self.database.security.unseal(item.content))
        expected = value.get("accounts", {item.connection_id: item.account_key})
        grants = await self.database.dots.grants(db, actor.id, sorted(expected), lock=lock)
        if {grant.id: account_key(grant) for grant in grants} != expected:
            raise HTTPException(404, "This account was replaced. The earlier follow-up is unavailable.")
        return item

    async def edit(
        self, actor: User, identity: str, body: DotItemEdit, *, db: AsyncSession | None = None,
    ) -> DotItemView:
        if db is None:
            async with self.database.sessions.begin() as transaction:
                return await self.edit(actor, identity, body, db=transaction)
        item = await self.owned_item(db, actor, identity, lock=True)
        if item.revision != body.revision:
            raise HTTPException(409, "This follow-up changed. Refresh it before editing.")
        until = body.snoozed_until.astimezone(UTC).isoformat() if body.snoozed_until else None
        if until is not None and until <= datetime.now(UTC).isoformat():
            raise HTTPException(422, "Choose a future snooze time.")
        item.state, item.snoozed_until = body.state, until
        item.owner_controlled = body.state != "open"
        item.owner_revision += 1
        item.revision += 1
        return self.view(item)

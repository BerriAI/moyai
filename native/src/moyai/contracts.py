"""Serializable, server-authored inputs to native agent execution."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field, replace
from typing import Any, Literal

from pydantic import BaseModel, Field, PrivateAttr, model_validator

from .bot_authority import BotExecutionAuthority, bot_grants_key, bot_memory_namespace
from .guest_contracts import GuestBinding
from .inbound_events import InboundEvent
from .models import Harness, PayerMode
from .product_identity import ProductGrant


class GuidanceChanged(PermissionError):
    """A newer authenticated input fenced an action before it executed."""


@dataclass
class Grant:
    id: str
    kind: str
    revision: int
    credential: str  # Encrypted; opened only on the trusted worker.
    read_only: bool = True
    policy: dict[str, Any] = field(default_factory=dict)

    @property
    def stored_revision(self) -> int:
        """The connection's own revision. `revision` leaves out the changes to what Dot may read by itself."""
        return self.revision + self.policy.get("attention_revisions", 0)

    @property
    def bare(self) -> Grant:
        """The grant as a background review holds it: no credential and no policy, but still following Dot's switch."""
        return replace(self, credential="", policy={
            key: value for key, value in self.policy.items() if key == "attention_revisions"
        })

    @property
    def access(self) -> Grant:
        """The grant as a person's chat holds it: without what Dot may read by itself."""
        return replace(self, policy={
            key: value for key, value in self.policy.items()
            if key not in {"use_proactively", "attention_tools", "attention_revisions"}
        })


@dataclass(frozen=True)
class ExecutionContext:
    """Policy context, independent of the conversation's display/ACL context."""

    visibility: str = "private"
    surface: str = "web"


@dataclass
class RunScope:
    session_id: str
    turn_id: str
    actor_id: str
    model: str
    grants: list[Grant] = field(default_factory=list)
    visibility: str = "private"
    surface: str = "web"
    product_grant: ProductGrant | None = None
    swarm_id: str | None = None
    swarm_name: str | None = None
    delegation_depth: int = 0
    delegation_generated: bool = False
    # Chosen by the workflow and carried into tool activities. Old payloads
    # must retain SDK delegation and its shared parent computer.
    interactive_delegation: bool = False
    # Workflow-owned state, carried through replay and history checkpoints.
    # Older activity payloads retain synchronous delegation.
    background_delegation: bool = False
    background_agents: list[str] = field(default_factory=list)
    agent_messages: bool = False
    message_watches: list[str] = field(default_factory=list)
    execution_context: ExecutionContext | None = None
    history_segment: int = 0
    # Recorded by the workflow, so old activity inputs keep the original stream.
    workflow_public_events: bool = False
    goal_generation: int | None = None
    responsibility_id: str | None = None
    responsibility_generation: int | None = None
    attention: bool = False
    discovery: bool = False
    attention_judgment: bool = False
    discovery_repositories: dict[str, list[tuple[str, str]]] = field(default_factory=dict)
    # Initial scan focus is separate from the full owner-approved read authority.
    # None preserves the historical two-phase attention workflow.
    discovery_scan_accounts: list[str] | None = None
    # Host-read scalar evidence for the SDK's deterministic output validator.
    # Publication independently revalidates against the encrypted occurrence.
    discovery_records: dict[str, list[dict[str, str | int | bool]]] = field(default_factory=dict)
    # Notifications present when an ordinary Dot turn was prepared. Settlement
    # records this cursor; later deliveries enter the next prepared input.
    dot_notification_cursor: int | None = None
    bot: BotExecutionAuthority | None = None
    # Workflow version selects settlement of new human web questions only.
    bot_questions: bool = False
    bot_account_requests: bool = False
    # Frozen when a human web turn is prepared. Historical workflows lack the tool.
    can_propose_bots: bool = False
    automations_enabled: bool = True
    # Added only by the trusted guest broker after resolving its opaque token.
    # A guest must never receive or supply this credential-bearing RunScope.
    guest: GuestBinding | None = None
    billing_payer_id: str | None = None
    tool_ownership: PayerMode | None = None

    @property
    def tool_actor_id(self) -> str:
        return self.payer_id if self.tool_ownership == "session_creator" else self.actor_id

    @property
    def root_run_id(self) -> str:
        """One logical turn can contain several SDK runs across Temporal histories."""
        identity = self.turn_id if not self.history_segment else f"{self.turn_id}:segment:{self.history_segment}"
        return identity + ":judgment" if self.attention_judgment else identity

    @property
    def authority(self) -> ExecutionContext:
        return self.execution_context or ExecutionContext(self.visibility, self.surface)

    @property
    def payer_id(self) -> str:
        return self.billing_payer_id or (self.bot.payer_id if self.bot is not None else self.actor_id)

    @property
    def gateway_login_connection_id(self) -> str | None:
        return next((grant.id for grant in self.grants if grant.policy.get("gateway_login")), None)

    @property
    def grants_key(self) -> str:
        if self.bot is not None:
            return bot_grants_key(self.grants, self.bot.resources, self.bot.peers)
        return hashlib.sha256(json.dumps(
            sorted((grant.id, grant.revision) for grant in self.grants)
        ).encode()).hexdigest()

    @property
    def conversation_id(self) -> str:
        if self.bot is not None:
            if self.bot.conversation_scope == "bot":
                return hashlib.sha256(json.dumps([
                    "bot-shared-v1", self.bot.bot_id, self.session_id, self.model,
                ]).encode()).hexdigest()
            return hashlib.sha256(json.dumps([
                "bot", self.bot.bot_id, self.bot.audience, self.session_id, self.model, self.grants_key,
            ]).encode()).hexdigest()
        # Native history search must have the same privacy boundary as native
        # history reuse. A shared product session is not a shared working context.
        return hashlib.sha256(json.dumps([
            self.session_id, self.actor_id, self.model, self.grants_key,
        ]).encode()).hexdigest()

    @property
    def memory_namespace(self) -> str:
        if self.surface == "restricted_web":
            return f"restricted/{self.session_id}"
        if self.bot is not None:
            return bot_memory_namespace(self.bot.bot_id, self.bot.audience, self.grants_key, self.bot.memory_scope)
        # Harness memory paths require bounded ASCII segments. Preserve existing
        # native UUID namespaces; canonical product IDs can contain ":"/Unicode.
        actor_segment = self.actor_id if re.fullmatch(
            r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", self.actor_id,
        ) else "identity-" + hashlib.sha256(self.actor_id.encode()).hexdigest()
        if self.authority.surface == "slack":
            return f"slack/{self.session_id}/{actor_segment}/{self.grants_key}"
        return f"{self.authority.visibility}/{actor_segment}/{self.grants_key}"

    @property
    def workspace_key(self) -> str:
        grants_key = self.grants_key
        if self.tool_ownership is not None and (self.surface == "restricted_web" or self.authority == ExecutionContext("shared", "web")):
            # Remote MCP credentials stay on the broker. Participants can share
            # the same computer while each turn retains its exact tool grants.
            grants_key = hashlib.sha256(json.dumps(sorted(
                (grant.id, grant.revision) for grant in self.grants if grant.kind != "mcp"
            )).encode()).hexdigest()
        if self.surface == "restricted_web":
            return hashlib.sha256(json.dumps(["restricted", self.session_id, grants_key]).encode()).hexdigest()
        if self.bot is not None:
            if self.bot.conversation_scope == "bot":
                return hashlib.sha256(json.dumps(["bot-shared-v1", self.bot.bot_id]).encode()).hexdigest()
            return hashlib.sha256(json.dumps([
                "bot", self.bot.bot_id, self.bot.audience, self.grants_key,
            ]).encode()).hexdigest()
        shared_slack = self.visibility == "shared" and self.authority.surface == "slack"
        private_google = (
            self.visibility == self.authority.visibility == "private"
            and self.authority.surface in {"web", "automation"}
        )
        if shared_slack or private_google:
            # GitHub OAuth credentials never enter the shared computer. Files
            # and results requested here belong to the Slack conversation,
            # while private Google read tokens also stay on the trusted worker.
            # Changing those grants preserves the computer, not tool authority,
            # history or memory: their keys still include every grant revision.
            grants_key = hashlib.sha256(json.dumps(sorted(
                (grant.id, grant.revision) for grant in self.grants
                if not (
                    (shared_slack and grant.kind == "github" and grant.policy.get("oauth"))
                    or (
                        private_google and grant.kind in {"gmail", "google_calendar"}
                        and (grant.read_only or (grant.kind == "google_calendar" and grant.policy.get("calendar_event_writes") is True))
                        and grant.policy.get("oauth") is True
                        and grant.policy.get("product") is None
                    )
                )
            )).encode()).hexdigest()
        return hashlib.sha256(json.dumps([
            self.visibility, self.actor_id if self.visibility == "private" else "shared",
            grants_key,
        ]).encode()).hexdigest()


@dataclass
class InputImage:
    digest: str
    media_type: str
    name: str
    data: str = ""  # Hydrated by the activity; encrypted/offloaded in Temporal.
    # Keep the serialized type/field names compatible with recorded workflows.
    # Non-image uploads carry a reference for the shared attachment_copy tool.
    upload_id: str = ""
    size: int = 0


@dataclass
class PreparedTurn:
    scope: RunScope
    prompt: str
    conversation: str | None = None
    workspace: dict[str, Any] | None = None
    deferred_results: dict[str, Any] | None = None
    images: list[InputImage] = field(default_factory=list)
    # Result settlement intent, retained if a checkpoint activity is interrupted.
    checkpoint_workspace: bool = False
    checkpoint_waiting: bool = False
    # Recorded by preparation, never inferred from worker settings during replay.
    execution: Literal["central", "lambda_guest"] = "central"
    load_github_instructions: bool = False
    # The session's coding CLI; None runs the built-in agent.
    harness: Harness | None = None


@dataclass
class SteeringInput:
    turn_id: str
    prompt: str
    mode: Literal["asap", "when_idle"] = "asap"
    images: list[InputImage] = field(default_factory=list)


@dataclass
class CompletedTurn:
    scope: RunScope
    conversation: str
    output: str
    workspace: dict[str, Any] | None
    usage: dict[str, Any]
    deferred: bool = False
    checkpoint_workspace: bool = False


@dataclass(frozen=True)
class GuestObservation:
    binding: GuestBinding
    completed: CompletedTurn | None = None


class NewSession(BaseModel):
    title: str = Field(default="New conversation", max_length=300)
    visibility: Literal["private", "shared", "restricted"] = "shared"
    model: str | None = None
    harness: Harness | None = None


class NewMessage(BaseModel):
    # Transport provenance is assigned only by verified server ingress. It is
    # deliberately not a request field, even when a client submits these names.
    _event: InboundEvent | None = PrivateAttr(default=None)

    @property
    def authored_text(self) -> str:
        return self.prompt if self._event is None else self._event.text

    @property
    def source(self) -> dict[str, Any]:
        return {"kind": "web"} if self._event is None else self._event.source_data()

    @classmethod
    def from_event(
        cls, event: InboundEvent, *, connections: list[str] | None = None,
        model: str | None = None, mode: Literal["asap", "when_idle"] = "asap",
        reply_to: str | None = None,
    ) -> NewMessage:
        body = cls(prompt=event.prompt, request_key=event.request_key, attachments=list(event.attachments),
                   connections=connections or [], model=model, mode=mode, reply_to=reply_to)
        body._event = event.model_copy(deep=True)
        return body

    def validate_event(self, actor_id: str) -> None:
        event = self._event
        if event is not None and (
            event.sender_id != actor_id or event.request_key != self.request_key
            or event.prompt != self.prompt or event.attachments != tuple(self.attachments)
        ):
            raise ValueError("Inbound event does not match the admitted sender or message.")

    def with_model_input(self, prompt: str, *, context_status: str | None = None) -> NewMessage:
        body = self.model_copy(update={"prompt": prompt})
        if self._event is not None:
            body._event = self._event.with_model_input(prompt, context_status=context_status)
        return body

    prompt: str = Field(default="", max_length=500_000)
    request_key: str = Field(min_length=1, max_length=200)
    model: str | None = None
    mode: Literal["asap", "when_idle"] = "when_idle"
    connections: list[str] = Field(default_factory=list, max_length=30)
    attachments: list[str] = Field(default_factory=list, max_length=8)
    reply_to: str | None = Field(default=None, min_length=1, max_length=36)

    @model_validator(mode="after")
    def nonblank_prompt(self) -> NewMessage:
        if not self.prompt.strip() and not self.attachments:
            raise ValueError("Enter a message or attach a file.")
        if len(set(self.attachments)) != len(self.attachments):
            raise ValueError("A file can only be attached once per message.")
        return self


class SessionEdit(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=300)
    archived: bool | None = None
    pinned: bool | None = None
    folder: str | None = Field(default=None, max_length=200)
    unread: bool | None = None

    @model_validator(mode="after")
    def trim_title(self) -> SessionEdit:
        if self.title is not None:
            self.title = self.title.strip()
            if not self.title:
                raise ValueError("Enter a session name.")
        return self


class ApprovalReply(BaseModel):
    turn_id: str
    request_key: str = Field(min_length=1, max_length=200)
    approvals: dict[str, bool] = Field(default_factory=dict)
    answers: dict[str, Any] = Field(default_factory=dict)
    browser_logins: dict[str, Literal["signed_in", "cancelled"]] = Field(default_factory=dict)


class QueuedEdit(BaseModel):
    prompt: str = Field(min_length=1, max_length=500_000)


class EffectResolution(BaseModel):
    outcome: Literal["completed", "not_executed"]
    evidence: str = Field(min_length=10, max_length=20_000)


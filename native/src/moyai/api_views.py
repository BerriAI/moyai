"""Response models and shared record projections for native HTTP routes.

These are the source of the generated frontend types (native/web/generated/api).
"""

from __future__ import annotations

import json
import re
from typing import TYPE_CHECKING, Annotated, Any, Literal

from app import google_calendar_changes
from app.automation_definitions import Timing
from pydantic import MISSING, BaseModel, ConfigDict, Field, JsonValue, RootModel, computed_field
from pydantic_ai.messages import ToolCallPart
from pydantic_ai_harness.ask_user import AskUserRequest

from .bot_account_contracts import ACCOUNT_TOOL, BotAccountRequest
from .bot_contracts import BotConversation, BotDefinition
from .bot_creation_proposals import TOOL_NAME as BOT_CREATION_TOOL
from .bot_creation_proposals import definition as bot_definition
from .connection_attention_models import ConnectionAttentionView
from .connection_policy import GitHubInstructionSource
from .contracts import Harness
from .gateway_config import GatewayConfig, GatewayDiscovery
from .mcp_remote import RemoteMCPConfig
from .preferences.general_preferences import GeneralPreferences
from .product_history import absent
from .workspace_features import WorkspaceFeatures

if TYPE_CHECKING:
    from .models import Session, Turn


class MeUser(BaseModel):
    id: str
    name: str
    role: str
    individual: bool


class Me(BaseModel):
    user: MeUser
    csrf: str
    models: list[str]
    default_model: str
    harnesses: list[Harness]
    preferences: GeneralPreferences
    features: WorkspaceFeatures


class ApiView(BaseModel):
    """Response payload: fields with defaults are still always present in output."""

    model_config = ConfigDict(json_schema_serialization_defaults_required=True)


class HealthStatus(ApiView):
    status: Literal["ok"]
    engine: str
    durability: str


class AuthConfig(ApiView):
    password_enabled: bool
    google_enabled: bool
    entra_enabled: bool = False
    okta_enabled: bool
    access_enabled: bool
    gateway_enabled: bool = False


class LoginResult(ApiView):
    csrf: str
    # Product (organization) password sign-in only.
    authenticated: bool | None = None
    role: Literal["admin", "member"] | None = None


class LogoutResult(ApiView):
    signed_out: bool
    logout_url: str | None = None


class InvocableSkill(ApiView):
    id: str
    name: str
    description: str
    scope: str
    reference: str
    icon: str
    # Canonical (product) skill catalog only.
    revision: int | None = None
    archived: bool | None = None
    created_at: str | None = None
    updated_at: str | None = None
    can_manage: bool | None = None
    source: str | None = None


class InvocableSkillPage(ApiView):
    skills: list[InvocableSkill]
    has_more: bool
    next_offset: int | None
    # Canonical (product) skill catalog only.
    can_publish: bool | None = None
    capabilities: dict[str, bool] | None = None
    source: str | None = None
    note: str | None = None


class SessionSummary(ApiView):
    id: str
    title: str
    owner_id: str
    visibility: str
    surface: str
    model: str
    harness: Harness | None = None
    status: str
    active_turn: str | None
    archived: bool
    deleted: bool
    # A pydantic-ai WorkspaceRef; opaque to the web app beyond presence.
    workspace: dict[str, JsonValue] | None
    save_warning: str | None
    updated_at: str


class SessionListItem(SessionSummary):
    can_manage: bool
    pinned: bool
    folder: str
    participated: bool
    unread: bool


class SessionDetailSession(SessionSummary):
    chat_role: Literal["owner", "contributor", "viewer"] | None = None
    can_manage: bool
    pinned: bool
    folder: str
    unread: bool
    swarm_id: str | None = None
    parent_session_id: str | None = None


class TurnView(ApiView):
    billing_payer_id: str | None = None
    id: str
    session_id: str
    actor_id: str
    model: str
    status: str
    mode: str
    parent_turn: str | None
    enqueue_id: str | None
    connections: list[str]
    accepted_at: str | None
    # pydantic-ai RunUsage counters.
    usage: dict[str, JsonValue]
    error: str | None
    created_at: str
    finished_at: str | None


class GoalView(ApiView):
    elapsed_seconds: float
    objective: str
    status: Literal["active", "paused", "complete", "blocked", "budget_limited"]
    owner_id: str
    generation: int
    tokens_used: int
    token_budget: int | None
    turns: int
    blocked_count: int
    reason: str
    created_at: str


class GoalCommandResult(ApiView):
    goal: GoalView | None
    help: str | None = None


class GoalStartedResult(TurnView):
    goal: GoalView


class SessionTurn(TurnView):
    guidance_at: str | None
    is_self: bool


class MessageAttachment(ApiView):
    id: str
    name: str
    media_type: str
    size: int


class MessageAttachmentStatus(ApiView):
    file_id: str | None = None
    upload_id: str | None = None
    name: str | None = None
    bytes: int | None = None
    media_type: str | None = None
    error: Literal["unavailable"] | None = None
    preview_error: Literal["preview_unavailable"] | None = None


class SessionMessage(ApiView):
    sent_as_goal: bool = False
    id: int
    turn_id: str
    role: str
    author_id: str | None
    author_name: str | None
    is_self: bool
    content: str
    slack_mentions: dict[str, str] = Field(default_factory=dict)
    created_at: str
    attachments: list[MessageAttachment]
    source: Literal["slack", "delegation", "bot"] | None = None
    # Slack provenance (message_sources.source_view) only.
    source_url: str | None = None
    source_timestamp: str | None = None
    attachment_status: list[MessageAttachmentStatus] | None = None
    context_status: str | None = None
    edited: bool | None = None
    edited_in: Literal["web", "slack"] | None = None
    deleted: bool | None = None
    edited_after_start: bool | None = None
    attachments_changed: bool | None = None
    legacy_review_required: bool | None = None


class SlackDeliveryStatus(ApiView):
    pending: int
    sending: int
    rejected: int
    rejected_files: int = 0
    file_error_codes: list[str] = Field(default_factory=list)


class SlackDeliveryRetry(ApiView):
    retried: int


class SessionEffect(ApiView):
    id: str
    turn_id: str
    tool_name: str
    arguments: JsonValue


class PendingEffect(SessionEffect):
    created_at: str


class AutomationApproval(ApiView):
    """Validated bot scheduling proposal; the SDK call remains the approval identity."""

    title: str
    effect: str
    name: str
    prompt: str
    schedules: list[Timing]


class PendingToolCall(ApiView):
    """A pydantic-ai ToolCallPart awaiting an answer or approval."""

    tool_name: str
    args: str | dict[str, JsonValue] | None
    tool_call_id: str
    tool_kind: str | None = None
    id: str | None = None
    provider_name: str | None = None
    provider_details: dict[str, JsonValue] | None = None
    part_kind: str
    automation_approval: AutomationApproval | None = None

    @computed_field
    @property
    def calendar_change(self) -> google_calendar_changes.CalendarEventCreate | google_calendar_changes.CalendarEventEdit | google_calendar_changes.ReviewedCalendarEvent | None:
        match = re.fullmatch(r"google_calendar_[a-f0-9]{8}_(create|edit|cancel)_event", self.tool_name)
        if match is None:
            return None
        model = {"create": google_calendar_changes.CalendarEventCreate, "edit": google_calendar_changes.CalendarEventEdit,
                 "cancel": google_calendar_changes.ReviewedCalendarEvent}[match[1]]
        try:
            return model.model_validate(ToolCallPart(self.tool_name, self.args, tool_call_id=self.tool_call_id).args_as_dict())
        except ValueError:
            return None

    @computed_field
    @property
    def bot_creation(self) -> BotDefinition | None:
        if self.tool_name == BOT_CREATION_TOOL:
            try:
                return bot_definition(ToolCallPart(self.tool_name, self.args, tool_call_id=self.tool_call_id))
            except ValueError:
                pass
        return None


class PendingRequests(ApiView):
    calls: list[PendingToolCall]
    approvals: list[PendingToolCall]
    # Per tool_call_id metadata; its shape depends on the tool (e.g. browser sign-in).
    metadata: dict[str, dict[str, JsonValue]]

    @computed_field
    @property
    def account_request(self) -> BotAccountRequest | None:
        if self.approvals or len(self.calls) != 1 or self.calls[0].tool_name != ACCOUNT_TOOL:
            return None
        call = self.calls[0]
        try:
            args = ToolCallPart(call.tool_name, call.args, tool_call_id=call.tool_call_id).args_as_dict()
            return BotAccountRequest.model_validate(args)
        except ValueError:
            return None

    @computed_field
    @property
    def questions(self) -> list[AskUserRequest]:
        """Use the same validated questions for presentation and answer checking."""
        return [
            AskUserRequest.from_tool_call(ToolCallPart(
                call.tool_name, call.args, tool_call_id=call.tool_call_id,
            ))
            for call in self.calls if call.tool_name == "ask_user_question"
        ]


class CredentialRequestRef(ApiView):
    request_id: str


class BotQuestion(ApiView):
    """A saved question the current requester can answer in this conversation."""

    turn_id: str
    pending: PendingRequests
    can_reply_with_text: bool


class SessionReference(ApiView):
    """The product read adapter's view of a native session (resolve=true)."""

    id: str
    title: str
    owner_id: str
    visibility: str
    surface: str
    model: str
    status: str
    active_turn: str | None
    archived: bool
    deleted: bool
    created_at: str
    updated_at: str
    pinned: bool
    folder: str
    created_by_me: bool
    participated: bool
    parent_session_id: str | None
    # Present when product continuations are configured.
    source_session_id: str | None = None
    source_format: str
    execution_engine: str
    read_only: bool
    unread: bool
    workspace: None
    save_warning: None
    capabilities: dict[str, bool]
    can_manage: bool
    source: Literal["native", "legacy"]
    key: str
    url: str


class ToolCallActivity(ApiView):
    type: Literal["tool_call"]
    id: str
    name: str
    arguments: str | dict[str, JsonValue] | None


class ToolResultActivity(ApiView):
    type: Literal["tool_result"]
    id: str
    name: str
    content: str | None
    failed: bool


SavedActivity = Annotated[ToolCallActivity | ToolResultActivity, Field(discriminator="type")]


class ResponseStartEvent(ApiView):
    type: Literal["response_start"]
    run_id: str
    step: int


class TextEvent(ApiView):
    type: Literal["text_start", "text_delta", "text_end"]
    index: int
    text: str
    phase: Literal["commentary", "final_answer"] | None


class AgentFinishedEvent(ApiView):
    type: Literal["agent_finished"]
    run_id: str


class CapabilityUpdateEvent(ApiView):
    type: Literal["capability"]
    name: str
    # asdict() of a public pydantic-ai capability update; shapes vary by capability.
    data: dict[str, Any]


class LiveEvent(RootModel[Annotated[
    ResponseStartEvent | TextEvent | ToolCallActivity | ToolResultActivity | AgentFinishedEvent | CapabilityUpdateEvent,
    Field(discriminator="type"),
]]):
    """One `data:` frame of GET /api/sessions/{id}/events (see presentation.public_event)."""


class SessionDetail(ApiView):
    goal: GoalView | None = None
    bot: BotConversation | None = None
    bot_questions: list[BotQuestion] = Field(default_factory=list)
    more_bot_questions: bool = False
    session: SessionDetailSession
    turns: list[SessionTurn]
    has_unsettled_effects: bool
    effects: list[SessionEffect]
    transcript_version: str | None = None
    slack_delivery: SlackDeliveryStatus | None = None
    reference: SessionReference | None = None
    activity: list[SavedActivity] | None = None
    can_answer: bool | None = None
    pending: PendingRequests | None = None
    can_reply_with_text: bool | None = None
    question_deadline: str | None = None
    credential_requests: list[CredentialRequestRef] | None = None
    messages: list[SessionMessage] | None = None


class WorkCommentary(ApiView):
    id: str
    text: str
    phase: Literal["commentary"]
    created_at: str


class WorkProgressMessage(ApiView):
    id: str
    text: str
    phase: Literal["commentary", "final_answer"]
    created_at: str


class WorkToolProgress(ApiView):
    id: str
    name: str
    status: Literal["running", "completed", "failed", "interrupted"]
    created_at: str
    finished_at: str | None


class WorkAgentProgress(ApiView):
    id: str
    session_id: str | None
    parent_id: str | None
    parent_name: str | None
    name: str
    avatar: int
    depth: int
    status: str
    created_at: str
    updated_at: str
    messages: list[WorkProgressMessage]
    tools: list[WorkToolProgress]
    messages_limited: bool
    tools_limited: bool


class TurnWorkProgress(ApiView):
    messages: list[WorkCommentary]
    # Present only with include_activity=true.
    tools: list[WorkToolProgress] | None = None
    subagents: list[WorkAgentProgress] | None = None
    tools_limited: bool | None = None
    subagents_limited: bool | None = None


class WorkActionDetail(WorkToolProgress):
    input: str | None
    output: str | None
    restricted: bool
    input_truncated: bool
    output_truncated: bool


class FailureCauseView(ApiView):
    type: str
    application_type: str | MISSING = absent()
    activity_type: str | MISSING = absent()
    activity_id: str | MISSING = absent()


class FailureRuntimeView(ApiView):
    exception_chain: list[FailureCauseView]


class FailureActionView(ApiView):
    id: str
    tool: str
    timestamp: str | None
    status: Literal["completed", "failed", "interrupted"]


class FailureToolErrorView(FailureActionView):
    error: str | None
    restricted: bool
    truncated: bool


class FailureUsageView(ApiView):
    requests: int | float | MISSING = absent()
    input_tokens: int | float | MISSING = absent()
    output_tokens: int | float | MISSING = absent()


class TurnFailureDetails(ApiView):
    session_id: str
    turn_id: str
    workflow_id: str
    # Uses the same runtime state vocabulary as TurnView.
    status: str
    model: str
    summary: str
    created_at: str
    finished_at: str | None
    runtime: FailureRuntimeView | None
    notes: list[str]
    last_action: FailureActionView | None
    recent_failures: list[FailureToolErrorView]
    failures_limited: bool
    usage: FailureUsageView


class SessionUpdateResult(ApiView):
    updated: bool


class SessionDeleteResult(ApiView):
    deleted: bool


class SessionRestoreResult(ApiView):
    restored: bool


class QueuedTurnUpdateResult(ApiView):
    updated: bool


class QueuedTurnCancelResult(ApiView):
    cancelled: bool


class SessionStopResult(ApiView):
    status: Literal["stopping"]


class EffectResolveResult(ApiView):
    recorded: bool


class ConnectionPolicyView(ApiView):
    github_instructions: GitHubInstructionSource | MISSING = absent()
    gateway_login: bool | MISSING = absent()
    allowed_tools: list[str] | None = None
    require_approval: bool = True
    oauth: bool = False
    oauth_account: str = ""
    use_proactively: bool = False
    attention_tools: list[str] | None = None
    product: dict[str, JsonValue] | None = None
    mcp: RemoteMCPConfig | None = None
    gateway: GatewayConfig | None = None
    gateway_discovery: GatewayDiscovery | None = None


class ConnectionView(ApiView):
    id: str
    name: str
    kind: Literal["github", "gitlab", "linear", "notion", "slack", "mcp", "litellm", "gmail", "google_calendar"]
    owner_id: str
    shared: bool
    read_only: bool
    enabled: bool
    revision: int
    policy: ConnectionPolicyView
    source: Literal["product"] | None = None
    attention: ConnectionAttentionView | None = None


class ConnectionToolPreview(ApiView):
    name: str
    description: str | None
    server: str | None = None


class ConnectionCheck(ApiView):
    tool_count: int
    tools: list[ConnectionToolPreview]


class SessionFile(ApiView):
    id: str
    name: str
    media_type: str
    size: int
    created_at: str


class PlanStep(ApiView):
    id: str
    content: str
    status: Literal["pending", "in_progress", "completed", "cancelled", "blocked"]
    active_form: str
    parent_id: str | None
    depends_on: list[str]


def session_view(session: Session) -> dict[str, Any]:
    from .slack_messages import plain_slack_title

    return {
        "id": session.id, "title": plain_slack_title(session.title) if session.surface == "slack" else session.title, "owner_id": session.owner_id,
        "visibility": "restricted" if session.surface == "restricted_web" else session.visibility,
        "surface": "web" if session.surface == "restricted_web" else session.surface,
        "model": session.model, "harness": session.harness, "status": session.status,
        "active_turn": session.active_turn, "archived": session.archived, "deleted": session.deleted,
        "workspace": json.loads(session.workspace) if session.workspace else None,
        "save_warning": session.save_warning, "updated_at": session.updated_at,
    }


def turn_view(turn: Turn) -> dict[str, Any]:
    return {
        "id": turn.id, "session_id": turn.session_id, "actor_id": turn.actor_id, "billing_payer_id": turn.billing_payer_id,
        "model": turn.model, "status": turn.status, "mode": turn.mode,
        "parent_turn": turn.parent_turn, "enqueue_id": turn.enqueue_id,
        "connections": json.loads(turn.connections),
        "accepted_at": turn.accepted_at, "usage": json.loads(turn.usage),
        "error": turn.error, "created_at": turn.created_at, "finished_at": turn.finished_at,
    }

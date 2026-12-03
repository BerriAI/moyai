"""Host policy at the SDK's validation, execution and deferred-decision seams.

The SDK still owns tool execution and approvals. This capability only refuses
operations in the wrong execution context; it never approves, answers, retries,
creates a child, or applies configuration on the model's behalf.
"""

from __future__ import annotations

from typing import Any

from pydantic_ai import DeferredToolRequests, DeferredToolResults, RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.exceptions import ModelRetry, ToolFailed
from pydantic_ai.messages import ToolCallPart, ToolReturnPart
from pydantic_ai.tools import ToolDefinition, ToolDenied

from .contracts import RunScope
from .delegation import responsive_coordinator

# These are application-owned tool names, not provider-supplied annotations.
# A configuration decision must never be redirected into a managed child.
CONFIGURATION_TOOLS = frozenset({
    "bot_peer_request_access",
    "bot_peer_propose_request",
    "bot_peer_connect_private",
    "bot_secret_request_access", "bot_secret_change", "bot_connection_request",
    "automation_create", "automation_update", "automation_enable",
    "automation_pause", "automation_retire",
    "automation_propose",
})
SECURE_INPUT_TOOLS = frozenset({"credentials_request", "request_browser_login"})
QUESTION_TOOL = "ask_user_question"
UNSUPPORTED_DEFERRED = (
    "This deferred operation cannot wait in the shared coordinator. No human answer "
    "was supplied. Inspect any existing request or effect receipt before continuing; "
    "do not automatically repeat or delegate an operation whose dispatch is uncertain."
)


def enabled(scope: RunScope) -> bool:
    # The same staged contract releases coordinator questions. Old activity
    # payloads and existing approval continuations retain their prior behavior.
    return scope.bot_clarifications and responsive_coordinator(scope)


def refusal(name: str) -> str:
    if name in CONFIGURATION_TOOLS:
        return (
            "This bot configuration decision belongs in the bot's administration controls. "
            "This execution context cannot apply it through a tool approval. "
            "Do not delegate it to a child or ask a clarification as a substitute for approval. "
            "Use the existing bot settings/access/schedule controls; no configuration was approved."
            " For a schedule change, the shared coordinator can use automation_propose to record "
            "the exact change for a configurer to review without holding this conversation open."
            " For a bot connection request, use bot_peer_propose_request for source-side review; "
            "the target's separate sharing approval is still required."
        )
    return (
        "This operation requires a managed child, where its exact-action approval or secure input "
        "can be handled without blocking the shared coordinator. Use spawn_agent for the task "
        "and let that child request any required decision. No approval or answer was granted here. "
        "Do not substitute ask_user_question for an approval or secure input."
    )


def require_placement(ctx: RunContext[RunScope], tool: ToolDefinition) -> None:
    scope = ctx.deps
    child_configuration = bool(
        scope.bot_clarifications and scope.bot_coordinator_events and scope.bot is not None
        and scope.bot.conversation_scope == "bot" and scope.delegation_depth
        and tool.name in CONFIGURATION_TOOLS
    )
    if not enabled(scope) and not child_configuration:
        return
    # Use the SDK's own run history and retry budget. A repeated refusal must
    # not become an unlimited model loop, and no process-local counter should
    # disappear on worker recovery. An older turn's refusal is not this turn's.
    if any(
        message.run_id == ctx.run_id
        and any(
            isinstance(part, ToolReturnPart) and part.tool_name == tool.name
            and part.outcome in {"failed", "denied"}
            and part.content in (refusal(tool.name), UNSUPPORTED_DEFERRED)
            for part in message.parts
        )
        for message in reversed(ctx.messages)
    ):
        raise ModelRetry("Do not repeat this refused coordinator operation. " + refusal(tool.name))
    if (
        child_configuration or ctx.tool_call_approved or tool.kind in {"unapproved", "external"}
        or tool.name in SECURE_INPUT_TOOLS
    ):
        raise ToolFailed(refusal(tool.name))


class BotToolPlacement(AbstractCapability[RunScope]):
    id = "moyai_bot_tool_placement"

    def get_instructions(self):
        def instructions(ctx: RunContext[RunScope]) -> str:
            if not enabled(ctx.deps):
                return ""
            return (
                "You are the shared bot coordinator. Exact-action approvals and task-specific secure "
                "input belong in managed children created with spawn_agent. Bot configuration decisions "
                "belong in the existing administration controls, never in a child. Already-authorized "
                "memory, bot Slack messages and configuration operations remain subject to their existing "
                "services' permissions. ask_user_question is only for clarification, never permission "
                "or credentials. The host enforces these execution rules."
            )
        return instructions

    async def before_tool_validate(
        self, ctx: RunContext[RunScope], *, call: ToolCallPart, tool_def: ToolDefinition,
        args: str | dict[str, Any],
    ) -> str | dict[str, Any]:
        # Static approvals are classified before the execution hooks. Secure
        # input must be stopped before its body creates a pending request.
        require_placement(ctx, tool_def)
        return args

    async def before_tool_execute(
        self, ctx: RunContext[RunScope], *, call: ToolCallPart, tool_def: ToolDefinition,
        args: dict[str, Any],
    ) -> dict[str, Any]:
        # Retain the policy for SDK callers that execute an already-validated
        # call. This hook precedes effect reservations, not ToolCaller.
        require_placement(ctx, tool_def)
        return args

    async def handle_deferred_tool_calls(
        self, ctx: RunContext[RunScope], *, requests: DeferredToolRequests,
    ) -> DeferredToolResults | None:
        if not enabled(ctx.deps):
            return None
        # This public SDK seam also covers argument-validator and runtime
        # ApprovalRequired, including target-dependent GitHub policy.
        approvals = {
            call.tool_call_id: ToolDenied(refusal(call.tool_name))
            for call in requests.approvals
        }
        calls = {
            call.tool_call_id: ToolFailed(UNSUPPORTED_DEFERRED)
            for call in requests.calls if call.tool_name != QUESTION_TOOL
        }
        # Only the registered SDK question tool can keep a deferred call here.
        # Provider metadata (including claimed read-only/config/question kinds)
        # cannot change this policy or turn a refusal into human consent.
        return requests.build_results(approvals=approvals, calls=calls) if approvals or calls else None

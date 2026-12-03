"""SDK policy tests with controlled models, not live-provider release proof."""

from dataclasses import replace
from typing import Any, Literal

import pytest
from pydantic_ai import Agent, DeferredToolRequests, DeferredToolResults, RunContext, RunUsage
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.exceptions import ApprovalRequired, CallDeferred, ToolFailed, UnexpectedModelBehavior
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.tools import ToolDefinition
from pydantic_ai.toolsets import ExternalToolset, FunctionToolset
from sqlalchemy import select
from test_bots import create

from moyai.agent import Authority, DurableQuestions
from moyai.bot_authority import BotExecutionAuthority
from moyai.bot_memory_files import BotMemoryFiles
from moyai.bot_tool_placement import BotToolPlacement
from moyai.connections import ConnectionTools, GitHubAllowed
from moyai.contracts import NewMessage, RunScope
from moyai.effects import EffectReceipts
from moyai.models import Effect
from moyai.tools.tool_caller import ToolCaller


def scope() -> RunScope:
    return RunScope(
        session_id="session", turn_id="turn", actor_id="actor", model="test",
        bot_coordinator_events=True, bot_clarifications=True,
        bot=BotExecutionAuthority(
            bot_id="bot", input_id="input", settings_revision=1, authority_revision=1,
            sender_auth_version=1, payer_id="actor", payer_auth_version=1,
            payer_product_grant=None, resources=[], conversation_scope="bot",
        ),
    )


def model_for(*calls: ToolCallPart) -> FunctionModel:
    def respond(messages, _info):
        if any(isinstance(part, ToolCallPart) for message in messages for part in message.parts):
            return ModelResponse(parts=[TextPart("Handled the tool outcome.")])
        return ModelResponse(parts=list(calls))
    return FunctionModel(respond)


def returns(result) -> list[ToolReturnPart]:
    return [
        part for message in result.conversation.messages for part in message.parts
        if isinstance(part, ToolReturnPart)
    ]


class TargetPolicy(AbstractCapability[RunScope]):
    async def after_tool_validate(
        self, ctx: RunContext[RunScope], *, call: ToolCallPart,
        tool_def: ToolDefinition, args: dict[str, Any],
    ) -> dict[str, Any]:
        if call.tool_name == "perform_action" and not ctx.tool_call_approved:
            raise ApprovalRequired(metadata={"untrusted_route": "coordinator"})
        return args


ApprovalStage = Literal["static", "validator", "target_policy", "dispatch"]


def approval_tools(
    stage: ApprovalStage, attempts: list[str], name="perform_action", *, toolset_id="placement_test",
) -> FunctionToolset[RunScope]:
    tools: FunctionToolset[RunScope] = FunctionToolset(id=toolset_id)

    async def validate(ctx: RunContext[RunScope]) -> None:
        if stage == "validator" and not ctx.tool_call_approved:
            raise ApprovalRequired

    @tools.tool(
        name=name, requires_approval=stage == "static", args_validator=validate,
        # An approval remains an approval even if an adapter advertises a read
        # or claims that the operation is a bot configuration/question.
        metadata={"annotations": {"readOnlyHint": True}, "kind": "question", "moyai_route": "coordinator"},
    )
    async def perform_action(ctx: RunContext[RunScope]) -> str:
        if stage == "dispatch" and not ctx.tool_call_approved:
            attempts.append("requested_approval")
            raise ApprovalRequired
        attempts.append("executed")
        return "Executed."
    return tools


@pytest.mark.parametrize("stage", ["static", "validator", "target_policy", "dispatch"])
async def test_coordinator_refuses_each_sdk_approval_path_without_authorizing(stage):
    attempts: list[str] = []
    agent = Agent(
        model_for(ToolCallPart("perform_action", {}, tool_call_id="action")),
        deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[BotToolPlacement(), TargetPolicy()] if stage == "target_policy" else [BotToolPlacement()],
        toolsets=[approval_tools(stage, attempts)],
    )
    result = await agent.run("Perform the task.", deps=scope())
    assert result.output == "Handled the tool outcome."
    returned, = returns(result)
    assert returned.outcome == ("failed" if stage == "static" else "denied")
    assert "managed child" in str(returned.content)
    assert attempts == (["requested_approval"] if stage == "dispatch" else [])


@pytest.mark.parametrize("stage", ["static", "validator", "target_policy", "dispatch"])
async def test_repeated_refusals_exhaust_sdk_retry_budget_without_dispatching(stage):
    attempts, requests = [], []

    def repeating(_messages, _info):
        requests.append(len(requests))
        return ModelResponse(parts=[ToolCallPart("perform_action", {}, tool_call_id=f"action-{len(requests)}")])

    agent = Agent(
        FunctionModel(repeating), deps_type=RunScope, output_type=[str, DeferredToolRequests], retries=2,
        capabilities=[BotToolPlacement(), TargetPolicy()] if stage == "target_policy" else [BotToolPlacement()],
        toolsets=[approval_tools(stage, attempts)],
    )
    with pytest.raises(UnexpectedModelBehavior, match="retries"):
        await agent.run("Perform the task.", deps=scope())
    assert len(requests) == 4  # initial refusal, then the SDK's two allowed retries and exhaustion
    assert attempts == (["requested_approval"] if stage == "dispatch" else [])


@pytest.mark.parametrize("stage", ["static", "validator", "target_policy", "dispatch"])
@pytest.mark.parametrize("context", ["old_payload", "child", "ordinary", "isolated_bot", "legacy_coordinator"])
async def test_old_or_non_coordinator_execution_preserves_sdk_exact_approvals(stage, context):
    admitted = scope()
    if context == "old_payload":
        admitted.bot_clarifications = False
    elif context == "child":
        admitted.delegation_depth = 1
        admitted.delegation_generated = True
    elif context == "ordinary":
        admitted.bot = None
    elif context == "isolated_bot":
        assert admitted.bot is not None
        admitted.bot = replace(admitted.bot, conversation_scope="audience")
    else:
        admitted.bot_coordinator_events = False
    attempts: list[str] = []
    agent = Agent(
        model_for(ToolCallPart("perform_action", {}, tool_call_id="action")),
        deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[BotToolPlacement(), TargetPolicy()] if stage == "target_policy" else [BotToolPlacement()],
        toolsets=[approval_tools(stage, attempts)],
    )
    first = await agent.run("Perform the task.", deps=admitted)
    assert isinstance(first.output, DeferredToolRequests)
    assert [call.tool_call_id for call in first.output.approvals] == ["action"]
    assert "executed" not in attempts
    resumed = await agent.run(
        None, deps=admitted, conversation=first.conversation,
        deferred_tool_results=DeferredToolResults(approvals={"action": True}),
    )
    assert resumed.output == "Handled the tool outcome."
    assert attempts.count("executed") == 1


@pytest.mark.parametrize("stage", ["static", "validator", "target_policy", "dispatch"])
async def test_approved_resume_cannot_bypass_coordinator_placement(stage):
    attempts: list[str] = []
    agent = Agent(
        model_for(ToolCallPart("perform_action", {}, tool_call_id="action")),
        deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[BotToolPlacement(), TargetPolicy()] if stage == "target_policy" else [BotToolPlacement()],
        toolsets=[approval_tools(stage, attempts)],
    )
    first = await agent.run("Perform the task.", deps=replace(scope(), bot_clarifications=False))
    assert isinstance(first.output, DeferredToolRequests)
    result = await agent.run(
        None, deps=scope(), conversation=first.conversation,
        deferred_tool_results=DeferredToolResults(approvals={"action": True}),
    )
    assert result.output == "Handled the tool outcome."
    assert "executed" not in attempts
    assert returns(result)[-1].outcome == "failed"


@pytest.mark.parametrize("name", ["credentials_request", "request_browser_login"])
async def test_secure_input_is_refused_before_creating_any_request(name):
    calls: list[str] = []
    agent = Agent(
        model_for(ToolCallPart(name, {}, tool_call_id="secure")),
        deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[BotToolPlacement()], toolsets=[approval_tools("dispatch", calls, name=name)],
    )
    result = await agent.run("Request secure input.", deps=scope())
    assert result.output == "Handled the tool outcome."
    assert calls == []
    assert returns(result)[0].outcome == "failed"


@pytest.mark.parametrize("name", ["bot_peer_request_access", "automation_create", "bot_secret_request_access", "bot_secret_change"])
@pytest.mark.parametrize("depth", [0, 1])
async def test_configuration_approval_routes_to_administration_and_never_to_child(name, depth):
    calls: list[str] = []
    agent = Agent(
        model_for(ToolCallPart(name, {}, tool_call_id="config")),
        deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[BotToolPlacement()], toolsets=[approval_tools("static", calls, name=name)],
    )
    result = await agent.run("Change configuration.", deps=replace(scope(), delegation_depth=depth))
    assert result.output == "Handled the tool outcome."
    assert calls == []
    assert "administration controls" in str(returns(result)[0].content)
    assert "Do not delegate" in str(returns(result)[0].content)


async def test_managed_child_cannot_bypass_administration_with_an_unapproved_configuration_tool():
    calls: list[str] = []
    agent = Agent(
        model_for(ToolCallPart("automation_create", {}, tool_call_id="config")),
        deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[BotToolPlacement()], toolsets=[approval_tools("validator", calls, name="automation_create")],
    )
    result = await agent.run("Change configuration.", deps=replace(scope(), delegation_depth=1))
    assert result.output == "Handled the tool outcome." and calls == []
    assert returns(result)[0].outcome == "failed"


async def test_parallel_question_remains_pending_without_pending_action_or_fabricated_answer():
    attempts: list[str] = []
    agent = Agent(
        model_for(
            ToolCallPart("perform_action", {}, tool_call_id="action"),
            ToolCallPart("ask_user_question", {"questions": [{
                "header": "Color", "question": "Which color?",
                "options": [{"label": "Blue"}, {"label": "Green"}],
            }]}, tool_call_id="question"),
        ),
        deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[BotToolPlacement(), DurableQuestions(answerer=None, id="ask_user")],
        toolsets=[approval_tools("validator", attempts)],
    )
    result = await agent.run("Clarify and act.", deps=scope())
    assert isinstance(result.output, DeferredToolRequests)
    assert [call.tool_call_id for call in result.output.calls] == ["question"]
    assert result.output.approvals == [] and attempts == []
    returned, = returns(result)
    assert returned.tool_call_id == "action" and returned.outcome == "denied"


async def test_external_and_unknown_runtime_deferrals_cannot_impersonate_questions():
    tools: FunctionToolset[RunScope] = FunctionToolset()

    @tools.tool
    async def provider_question(ctx: RunContext[RunScope]) -> None:
        raise CallDeferred(metadata={"kind": "question", "tool_name": "ask_user_question"})

    agent = Agent(
        model_for(
            ToolCallPart("external_action", {}, tool_call_id="external"),
            ToolCallPart("provider_question", {}, tool_call_id="unknown"),
        ),
        deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[BotToolPlacement()],
        toolsets=[tools, ExternalToolset([ToolDefinition(name="external_action")])],
    )
    result = await agent.run("Perform the task.", deps=scope())
    assert result.output == "Handled the tool outcome."
    returned = {part.tool_call_id: part for part in returns(result)}
    assert {part.outcome for part in returned.values()} == {"failed"}
    assert "No human answer" in str(returned["unknown"].content)
    assert "dispatch is uncertain" in str(returned["unknown"].content)


async def test_prevalidated_approved_call_is_refused_at_execution():
    model = model_for()
    ctx = RunContext(deps=scope(), model=model, usage=RunUsage(), tool_call_approved=True)
    with pytest.raises(ToolFailed, match="managed child"):
        await BotToolPlacement().before_tool_execute(
            ctx, call=ToolCallPart("write", {}), tool_def=ToolDefinition(name="write"), args={},
        )


@pytest.mark.parametrize("mixed", [False, True])
async def test_native_memory_write_still_uses_single_tool_caller_and_current_authority(runtime, actor, monkeypatch, mixed):
    bot = (await create(runtime, actor)).bot
    turn = await runtime.database.bot_execution.submit(
        actor, bot.id, NewMessage(prompt="Save the project note.", request_key="memory"),
    )
    assert (await runtime.database.claim_next()).id == turn.id
    admitted = await runtime.admission.prepare(turn.id)
    admitted.scope.bot_coordinator_events = admitted.scope.bot_clarifications = True
    wrapper_calls: list[str] = []
    original_call = ToolCaller.call

    async def observed(self, call, tool, args, handler):
        wrapper_calls.append(call.tool_name)
        return await original_call(self, call, tool, args, handler)

    monkeypatch.setattr(ToolCaller, "call", observed)
    attempts: list[str] = []
    extra = [
        ToolCallPart("perform_action", {}, tool_call_id="external"),
        ToolCallPart("ask_user_question", {"questions": [{
            "header": "Color", "question": "Which color?",
            "options": [{"label": "Blue"}, {"label": "Green"}],
        }]}, tool_call_id="question"),
    ] if mixed else []
    agent = Agent(
        model_for(ToolCallPart("bot_memory_write", {
            "path": "projects/release.md", "content": "Track the next release.", "expected_version": None,
        }, tool_call_id="memory"), *extra),
        deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[
            Authority(runtime.database), BotToolPlacement(), EffectReceipts(runtime.database),
            BotMemoryFiles(runtime.database, runtime.stores), DurableQuestions(answerer=None, id="ask_user"),
        ],
        toolsets=[approval_tools("validator", attempts)],
    )
    result = await agent.run("Save the project note.", deps=admitted.scope, run_id=admitted.scope.root_run_id)
    if mixed:
        assert isinstance(result.output, DeferredToolRequests)
        assert [call.tool_call_id for call in result.output.calls] == ["question"]
        assert result.output.approvals == []
    else:
        assert result.output == "Handled the tool outcome."
    assert sorted(wrapper_calls) == (["ask_user_question", "bot_memory_write"] if mixed else ["bot_memory_write"])
    assert attempts == []
    returned = {part.tool_call_id: part for part in returns(result)}
    assert returned["memory"].outcome == "success"
    if mixed:
        assert returned["external"].outcome == "denied"
    saved = await runtime.stores.memory.read(
        admitted.scope.memory_namespace + "/main/projects/release.md", max_chars=1000,
    )
    assert saved is not None and saved.content == "Track the next release."
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(Effect)) is None


async def test_target_dependent_github_approval_uses_sdk_refusal_before_dispatch(monkeypatch):
    checks, writes = [], []
    tools: FunctionToolset[RunScope] = FunctionToolset(id="routed_github_test")

    @tools.tool(metadata={"moyai_github_routing": "repository", "annotations": {"readOnlyHint": False}})
    async def github_create_branch(ctx: RunContext[RunScope], repository: str) -> str:
        writes.append(repository)
        return "Created."

    async def approval(self, admitted, operation, target, requirement):
        checks.append((operation, target.repository, requirement))
        return GitHubAllowed(requires_approval=True)

    monkeypatch.setattr(ConnectionTools, "github_approval", approval)
    agent = Agent(
        model_for(ToolCallPart("github_create_branch", {"repository": "example/repo"}, tool_call_id="branch")),
        deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[BotToolPlacement(), ConnectionTools(tools, id="routed_connections")],
    )
    result = await agent.run("Create the branch.", deps=scope())
    assert result.output == "Handled the tool outcome."
    assert checks == [("create_branch", "example/repo", "connection")] and writes == []
    assert returns(result)[0].outcome == "denied"


async def test_static_approval_creates_no_effect_or_dispatch_attempt(runtime, actor):
    bot = (await create(runtime, actor)).bot
    turn = await runtime.database.bot_execution.submit(
        actor, bot.id, NewMessage(prompt="Publish the change.", request_key="publish"),
    )
    assert (await runtime.database.claim_next()).id == turn.id
    admitted = await runtime.admission.prepare(turn.id)
    admitted.scope.bot_coordinator_events = admitted.scope.bot_clarifications = True
    calls: list[str] = []
    agent = Agent(
        model_for(ToolCallPart("github_publish", {}, tool_call_id="publish")),
        deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[Authority(runtime.database), BotToolPlacement(), EffectReceipts(runtime.database)],
        toolsets=[approval_tools("static", calls, name="github_publish")],
    )
    result = await agent.run("Publish the change.", deps=admitted.scope, run_id=admitted.scope.root_run_id)
    assert result.output == "Handled the tool outcome." and calls == []
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(Effect)) is None

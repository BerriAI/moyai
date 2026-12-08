"""A model outside the enabled ones crosses into a Temporal model request by name and is built there."""

from __future__ import annotations

import uuid
from datetime import timedelta

from pydantic_ai import Agent
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin, PydanticAIWorkflow
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart, UserPromptPart
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.models.openai import OpenAIResponsesModel
from pydantic_ai_harness import SubAgents
from temporalio import workflow
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

from moyai.agent import inference_models
from moyai.gateway_models import GatewayDurability, GatewayModels
from moyai.settings import Settings

BUILT: list[str] = []


def build(name: str) -> FunctionModel:
    """Answers with its own name, after handing a copy of itself one task when the prompt asks for that."""
    def respond(messages, info) -> ModelResponse:
        parts = [part for message in messages for part in message.parts]
        child = next((part.content for part in parts if isinstance(part, ToolReturnPart)), None)
        if child is None and any(isinstance(part, UserPromptPart) and part.content == "Delegate." for part in parts):
            return ModelResponse(parts=[ToolCallPart("delegate_task", {"agent_name": "self", "task": "Which model?"})])
        return ModelResponse(parts=[TextPart(f"answered by {name}" + (f", child {child}" if child else ""))])

    BUILT.append(name)
    return FunctionModel(respond, model_name=name)


MODELS = GatewayModels(build, ["enabled-model"])


@workflow.defn(sandboxed=False)
class Ask(PydanticAIWorkflow):
    @workflow.run
    async def run(self, name: str, prompt: str) -> str:
        # The same selection the turn workflow makes.
        return (await self.__pydantic_ai_agents__[0].run(prompt, model=MODELS.get(name, name))).output


async def test_a_turn_runs_on_a_gateway_model_the_worker_was_not_started_with():
    agent = Agent(MODELS["enabled-model"], name="gateway_models", capabilities=[
        SubAgents(include_self=True), GatewayDurability(models=MODELS),
    ])
    Ask.__pydantic_ai_agents__ = [agent]
    environment = await WorkflowEnvironment.start_local(plugins=[PydanticAIPlugin()])
    async with environment, Worker(environment.client, task_queue="gateway-models", workflows=[Ask]):
        async def ask(name: str, prompt: str = "Which model?") -> str:
            return await environment.client.execute_workflow(
                Ask.run, args=[name, prompt], id=str(uuid.uuid4()), task_queue="gateway-models",
                execution_timeout=timedelta(seconds=30),
            )

        assert await ask("enabled-model") == "answered by enabled-model"
        assert await ask("team-model") == "answered by team-model"
        # A copy of the agent that it hands a task to runs on the same model.
        assert "answered by team-model, child" in (delegated := await ask("team-model", "Delegate."))
        assert delegated.count("answered by team-model") == 2
    assert BUILT == ["enabled-model", "team-model"] and list(MODELS) == ["enabled-model"]


def test_the_worker_lists_the_enabled_models_and_builds_any_other_for_the_same_gateway():
    models = inference_models(Settings(_env_file=None, default_model="enabled-model"))
    other = models["team-model"]
    assert list(models) == ["enabled-model"] and models.get("team-model") is None
    assert isinstance(other, OpenAIResponsesModel) and other.model_name == "team-model"
    assert other.client is models["enabled-model"].client and other is models["team-model"]

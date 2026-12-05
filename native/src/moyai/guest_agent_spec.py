"""Public SDK composition shared by the guest and trusted model preparation.

No Runtime, database, cloud clients or credential-bearing RunScope is imported
by this module. The first executable protocol exposes synchronous helpers;
adding a capability requires its trusted admission/settlement contract.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from pydantic_ai import Agent, RunContext
from pydantic_ai.models import Model
from pydantic_ai.tools import ToolDefinition
from pydantic_ai.toolsets import AbstractToolset
from pydantic_ai.usage import RunUsage
from pydantic_ai_harness import SubAgents

from .delegation_limits import MAX_DEPTH
from .guest_contracts import GuestOperationConflict

AGENT_NAME = "moyai_guest"
INSTRUCTIONS = (
    "Complete the user's task. You may delegate self-contained parts to the self agent. "
    "Helpers are part of this task and share its lifetime. Include everything a helper "
    "needs in its task. Return the answer when the work is complete."
)


def task_helpers() -> SubAgents:
    return SubAgents(include_self=True, max_depth=MAX_DEPTH + 1)


def helper_task(arguments: Mapping[str, Any]) -> str:
    """Enforce the synchronous self policy on raw and SDK-validated arguments.

    Harness removes unused options from its model schema, but its validator
    still inserts the function defaults before invoking execution hooks.
    """
    defaults = {"model": None, "background": False, "resume": None}
    if (
        arguments.get("agent_name") != "self"
        or not isinstance(task := arguments.get("task"), str) or not task
        or set(arguments) - {"agent_name", "task", *defaults}
        or any(arguments.get(key, value) is not value for key, value in defaults.items())
    ):
        raise GuestOperationConflict()
    return task


async def helper_definitions(model: Model, *, depth: int) -> list[ToolDefinition]:
    """Use the Harness's actual schema; do not maintain a second delegate tool."""
    if depth >= MAX_DEPTH:
        return []
    agent = Agent(model, name=AGENT_NAME)
    capability = task_helpers().for_agent(agent)
    toolset = capability.get_toolset()
    if not isinstance(toolset, AbstractToolset):
        raise TypeError("Review the pinned Harness's synchronous helper toolset contract.")
    tools = await toolset.get_tools(RunContext(deps=None, model=model, usage=RunUsage(), agent=agent))
    return [tool.tool_def for tool in tools.values()]

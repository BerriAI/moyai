"""Shared checkout discovery and authorization; provider fixtures supplement live E2E."""

from dataclasses import replace
from types import SimpleNamespace

import pytest
from pydantic import ValidationError
from pydantic_ai import RunContext, RunUsage
from pydantic_ai.models.test import TestModel
from test_product_connections import bridge, github_accounts, scope_for

from moyai.product_github_checkout import RepositoryCheckout

__all__ = ["bridge"]


@pytest.fixture
async def selected(bridge, monkeypatch):
    credentials = github_accounts(bridge, 3)
    for identity, name in enumerate(["BerriAI/other", "BerriAI/moyai", "BerriAI/unselected"], start=1):
        bridge.connectors.github.remember_repository(
            {"id": identity, "full_name": name, "owner": {"id": 1}}, credentials,
        )
    scope = await scope_for(bridge, "github")
    scope = replace(scope, grants=[grant for grant in scope.grants if grant.policy["product"]["repository_id"] != 3])
    ctx = RunContext(deps=scope, model=TestModel(), usage=RunUsage())
    monkeypatch.setattr("moyai.runtime.current", lambda: SimpleNamespace(product_connections=bridge))
    calls = []

    async def install(publisher, context, request):
        await publisher.check_target(request)
        await publisher.service.check(publisher.scope, publisher.grant)
        calls.append((publisher.target, publisher.grant.id, context.deps.turn_id))
        return {"repository_id": publisher.target, "directory": request.directory}

    monkeypatch.setattr("moyai.product_github_checkout.checkout", install)
    return ctx, calls


async def invoke(tools, ctx, arguments):
    tool = (await tools.get_tools(ctx))["github_checkout"]
    args = tool.args_validator.validate_python(arguments)
    return await tools.call_tool("github_checkout", args, ctx, tool)


@pytest.mark.parametrize("arguments", [
    {"directory": "/workspace/moyai"},
    {"repository": "BerriAI/moyai", "directory": "/workspace/../private"},
    {"repository": "BerriAI/moyai", "directory": "/workspace/moyai", "ref": "main~1"},
    {"repository": "BerriAI/moyai", "directory": "/workspace/moyai", "ref": "main", "number": 1},
])
def test_shared_checkout_retains_input_validation(arguments):
    with pytest.raises(ValidationError):
        RepositoryCheckout.model_validate(arguments)


async def catalog(capability, ctx):
    tools = await capability.toolset.for_run(ctx)
    await tools.__aenter__()
    await tools.for_run_step(ctx)
    return tools

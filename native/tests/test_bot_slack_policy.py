"""Historical policy and standalone behavior stay fail-closed."""

import json

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from test_bot_execution import authorize
from test_bot_slack_inputs import bot_slack, message, send
from test_bot_slack_installations import slack_sdk

from moyai.bot_authority import BotSlackPolicyAuthority
from moyai.bot_execution import AUTHORITY
from moyai.bot_slack_contracts import BotSlackPolicySelection
from moyai.bot_slack_models import BotSlackPolicy

__all__ = ["bot_slack", "slack_sdk"]


async def test_standalone_does_not_treat_native_mappings_as_organization_membership(runtime, actor, bot_slack):
    assert not bot_slack.organization_policy_available
    with pytest.raises(HTTPException) as disabled:
        await runtime.database.bot_slack.select_policy(actor, bot_slack.bot_id, BotSlackPolicySelection(
            revision=bot_slack.revision, sender_policy="organization_members", acknowledge_shared_context=True,
        ))
    assert disabled.value.status_code == 409
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(BotSlackPolicy)))
    turn = await send(runtime, bot_slack, message())
    source, _ = await authorize(runtime, turn)
    assert source.slack.policy == BotSlackPolicyAuthority()
    old = json.loads(AUTHORITY.dump_json(source))
    del old["slack"]["policy"]
    assert AUTHORITY.validate_python(old) == source


async def test_default_policy_revision_changes_revoke_existing_slack_work(runtime, actor, bot_slack):
    turn = await send(runtime, bot_slack, message())
    await runtime.database.bot_slack.select_policy(actor, bot_slack.bot_id, BotSlackPolicySelection(
        revision=bot_slack.revision, sender_policy="people_with_access",
    ))
    with pytest.raises(PermissionError):
        await authorize(runtime, turn)
    fresh = await send(runtime, bot_slack, message(event_id="EvFRESH", stamp="1795900001.000001"))
    source, _ = await authorize(runtime, fresh)
    assert source.slack.policy == BotSlackPolicyAuthority(revision=1)

"""Bot access is attributable, bounded, and live-revocable across senders."""

import json

import test_product_connections as product_connections

from moyai.bot_contracts import (
    BotConnectionAdd,
)
from moyai.bot_resources import BotConnectionAuthority
from moyai.models import Connection

bridge = product_connections.bridge
mixed_connections = product_connections.mixed_connections


async def connection(runtime, owner, *, read_only=False, require_approval=False):
    async with runtime.database.sessions.begin() as db:
        row = Connection(
            owner_id=owner.id, kind="github", name="Release repository",
            credential=runtime.security.seal("synthetic-resource-test-secret"),
            read_only=read_only,
            policy=json.dumps({"require_approval": require_approval, "allowed_tools": ["get_issue", "create_issue"]}),
        )
        db.add(row)
        await db.flush()
        return row


def access(row, revision=1, **changes):
    return BotConnectionAdd(
        revision=revision, connection_id=row.id, connection_revision=row.revision,
        acknowledge_access=True, **changes,
    )


async def resolved(runtime, bot_id, grant):
    async with runtime.database.sessions.begin() as db:
        return await runtime.database.bot_resources.resolve(
            db, bot_id, [BotConnectionAuthority(grant.id, grant.revision)],
        )

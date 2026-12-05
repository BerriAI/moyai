"""Template publication boundaries; actual-model app proof is separate."""


from test_bots import create
from test_dispatch_capacity import postgres_database

from moyai.bot_template_contracts import (
    BotTemplateContent,
    BotTemplateStart,
)

__all__ = ["postgres_database"]

CONTENT = BotTemplateContent(
    name="Release reviewer", description="Review a repository's release.",
    instructions="Ask which repository to review. Check its release notes. Ask before publishing.",
)


async def drafting(runtime, actor, key="draft"):
    bot = (await create(runtime, actor, key)).bot
    body = BotTemplateStart(revision=bot.revision, request_key=key)
    template = await runtime.database.bot_templates.start(actor, bot.id, body)
    turn = await runtime.database.claim_next()
    assert turn is not None
    prepared = await runtime.admission.prepare(turn.id)
    return bot, template, prepared.scope


async def ready(runtime, actor, key="draft"):
    bot, template, scope = await drafting(runtime, actor, key)
    await runtime.database.bot_templates.save_generated(scope, scope.root_run_id, CONTENT)
    return bot, await runtime.database.bot_templates.read(actor, template.id), scope


async def listed(runtime, actor, **kwargs):
    return await runtime.database.bot_templates.listing(actor, view="all", before=None, limit=50, **kwargs)

"""Canonical account/source checks on disposable PostgreSQL, not live app proof."""

from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ToolCallPart
from sqlalchemy import text
from test_product_bot_slack import admit, admitted_product, linked_bot, pytestmark, slack_sdk

from moyai.bot_inbox import BotInboxService
from moyai.bot_question_reads import BotQuestionReads
from moyai.questions import text_results

__all__ = ["admitted_product", "linked_bot", "pytestmark", "slack_sdk"]


async def pending(ctx):
    database = ctx.product.database
    turn = await admit(ctx)
    assert (await database.claim_next()).id == turn.id
    prepared = await database.admission.prepare(turn.id)
    prepared.scope.bot_coordinator_events = prepared.scope.bot_clarifications = True
    requests = DeferredToolRequests(calls=[ToolCallPart("ask_user_question", {"questions": [{
        "header": "Release", "question": "Which release?", "options": [{"label": "Blue"}, {"label": "Green"}],
    }]}, tool_call_id="release")])
    assert await database.save_result(
        prepared.scope, output="", usage={}, workspace=None, deferred=True,
        conversation=ConversationTypeAdapter.dump_json(Conversation(deferred_tool_requests=requests)).decode(),
    )
    return turn, requests


async def test_verified_slack_requester_can_review_and_answer_from_their_web_account(linked_bot):
    ctx = linked_bot
    database, actor = ctx.product.database, ctx.product.actor
    turn, requests = await pending(ctx)
    item, = (await BotQuestionReads(database).listing(
        actor, turn.session_id, view="open", before=None, limit=30,
    )).items
    assert item.state == "pending" and item.pending and item.can_cancel
    inbox, = (await BotInboxService(ctx.ctx).listing(
        actor, bot_id=None, view="open", before=None, limit=30,
    )).items
    assert inbox.turn_id == turn.id and inbox.question_state == "pending"
    answer = await database.resume(actor, turn.session_id, turn.id, "web-answer", text_results(requests, "Blue"))
    assert answer.actor_id == turn.actor_id == actor.id and answer.deferred_results is None


async def test_changed_slack_link_retains_stale_question_without_answer_controls(linked_bot):
    ctx = linked_bot
    database, actor = ctx.product.database, ctx.product.actor
    turn, _ = await pending(ctx)
    async with ctx.product.source.begin() as db:
        await db.execute(text("UPDATE moyai.users SET linked_user_id=NULL,link_status='awaiting_google' WHERE id=:id"),
                         {"id": ctx.source})
    item, = (await BotQuestionReads(database).listing(
        actor, turn.session_id, view="open", before=None, limit=30,
    )).items
    assert item.state == "stale" and item.pending is None and not item.can_cancel

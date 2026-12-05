"""Human peer responses retain native authority without target membership."""


from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ToolCallPart
from test_bot_peer_execution import pair

from moyai.bot_peer_contracts import BotPeerInput
from moyai.bot_peer_execution import BotPeerExecution
from moyai.contracts import ApprovalReply


async def wait_for_human(runtime, prepared, *, secure=False, approval=False):
    pending = DeferredToolRequests(
        calls=[ToolCallPart(
            "request_browser_login" if secure else "ask_user_question",
            {"questions": [{
                "header": "Color", "question": "Which color?", "options": [{"label": "Red"}, {"label": "Blue"}],
            }]}, tool_call_id="ask-color",
        )],
        approvals=[ToolCallPart("account_create_issue", {"title": "Release"}, tool_call_id="create-issue")]
        if approval else [],
    )
    assert await runtime.database.save_result(
        prepared.scope,
        conversation=ConversationTypeAdapter.dump_json(Conversation(deferred_tool_requests=pending)).decode(),
        output="", workspace=None, usage={}, deferred=True,
    )


def reply(turn_id, *, key="answer", color="Blue", approval=None):
    return ApprovalReply(
        turn_id=turn_id, request_key=key,
        answers={"ask-color": {"answers": [{"header": "Color", "selected": [color]}]}},
        approvals={"create-issue": approval} if approval is not None else {},
    )


async def waiting_peer(runtime, actor, **options):
    source, target, member, added, parent, prepared = await pair(runtime, actor)
    submitted = await BotPeerExecution(runtime.database).send(
        prepared.scope, "peer", BotPeerInput(target_bot_id=target.id, message="Check the release."),
    )
    assert (await runtime.database.claim_next()).id == submitted.turn_id
    context = await runtime.admission.prepare(submitted.turn_id)
    await wait_for_human(runtime, context, **options)
    return source, target, member, added, parent, prepared, submitted, context

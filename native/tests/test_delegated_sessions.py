"""Session admission, isolation and immutable handoff; live proof is separate."""


from pydantic_ai import Conversation, ConversationTypeAdapter


async def finish(runtime, prepared, output):
    assert await runtime.database.save_result(
        prepared.scope, conversation=ConversationTypeAdapter.dump_json(Conversation(
            conversation_id=prepared.scope.conversation_id,
        )).decode(), output=output, workspace=None, usage={},
    )
    await runtime.database.settle(prepared.scope.turn_id)

"""Bot context follows identity and admitted access, never the latest sender."""

from dataclasses import replace

from moyai.bot_authority import (
    BotConnectionAuthority,
    BotExecutionAuthority,
    BotPeerAuthority,
    BotSecretAuthority,
    bot_grants_key,
)
from moyai.contracts import Grant, RunScope


def scope():
    return RunScope(
        "coordinator", "turn", "sender-one", "model",
        grants=[Grant(id="source", kind="github", revision=1, credential="")],
        bot=BotExecutionAuthority(
            bot_id="bot-one", input_id="input-one", settings_revision=1, authority_revision=1,
            sender_auth_version=1, payer_id="creator", payer_auth_version=1, payer_product_grant=None,
            resources=[BotConnectionAuthority("resource", 1)],
        ),
    )


def context(value):
    return value.conversation_id, value.memory_namespace, value.workspace_key


def test_bot_context_is_stable_across_senders_and_distinct_from_personal_context():
    first = scope()
    assert first.bot is not None
    assert context(first) == context(replace(first, actor_id="sender-two"))
    assert context(first) != context(replace(first, bot=None))
    assert first.actor_id != first.bot.payer_id


def test_bot_memory_survives_recycling_but_child_conversation_is_independent():
    first = scope()
    child = replace(first, session_id="child", turn_id="child-turn")
    assert first.conversation_id != child.conversation_id
    assert first.memory_namespace == child.memory_namespace
    assert first.workspace_key == child.workspace_key  # authority compatibility, not a computer ID


def test_bot_audiences_identities_and_regrants_have_distinct_contexts():
    first = scope()
    assert first.bot is not None
    for authority in (
        replace(first.bot, bot_id="bot-two"),
        replace(first.bot, audience="slack:workspace:channel"),
        replace(first.bot, resources=[BotConnectionAuthority("resource", 2)]),
    ):
        assert all(before != after for before, after in zip(context(first), context(replace(first, bot=authority))))
    changed = replace(first, grants=[replace(first.grants[0], revision=2)])
    assert all(before != after for before, after in zip(context(first), context(changed)))


def test_bot_settings_changes_keep_context_and_namespaces_are_safe_segments():
    first = scope()
    assert first.bot is not None
    assert context(first) == context(replace(first, bot=replace(first.bot, settings_revision=2, authority_revision=2)))
    malformed = replace(first, bot=replace(first.bot, bot_id="../../private", audience="slack:💬"))
    assert ".." not in malformed.memory_namespace
    assert all(part.isascii() for part in malformed.memory_namespace.split("/"))


def test_secret_authority_partitions_legacy_context_without_changing_empty_historical_keys():
    import hashlib
    import json

    first = scope()
    assert first.bot is not None
    for peers in ([], [BotPeerAuthority("peer", 1)]):
        old = [[("source", 1)], [("resource", 1)]]
        if peers:
            old.append([("peer:peer", 1)])
        assert bot_grants_key(first.grants, first.bot.resources, peers, []) == hashlib.sha256(json.dumps(old).encode()).hexdigest()
    changed = replace(first, bot=replace(first.bot, secrets=[BotSecretAuthority("secret", 1)]))
    assert changed.bot is not None
    assert all(before != after for before, after in zip(context(first), context(changed)))
    newer = replace(changed, bot=replace(changed.bot, secrets=[BotSecretAuthority("secret", 2)]))
    assert all(before != after for before, after in zip(context(changed), context(newer)))

"""Thread payloads through the real durable adapters; transports are test doubles."""

import hashlib
import hmac
import json
import time
from urllib.parse import urlencode

import httpx
import pytest
from app.slack_format import slack_text
from pydantic import SecretStr
from sqlalchemy import func, select
from test_product_slack import bind
from test_product_slack import bridge as canonical_bridge
from test_product_slack import slack as canonical_slack
from test_slack_progress import queued, transport

from moyai.api import create_app
from moyai.models import Delivery, Turn
from moyai.slack import deliver_one, stage_deliveries
from moyai.slack_messages import (
    bot_secret_card,
    interaction_payload,
    navigation_action,
    personal_access_card,
    pr_cards,
    session_url,
    thread_message,
    web_url,
)
from moyai.slack_progress import stage_progress
from moyai.slack_questions import CHOICE_ACTION, SUBMIT_ACTION, SlackQuestions

PR = "https://github.com/BerriAI/moyai/pull/495"
URL = "https://moyai.example/#session"
bridge = canonical_bridge
slack = canonical_slack


def buttons(message):
    blocks = message.get("blocks", []) + [
        block for attachment in message.get("attachments", []) for block in attachment["blocks"]
    ]
    return [element for block in blocks if block["type"] == "actions" for element in block["elements"]]


def test_personal_access_card_has_an_authenticated_review_link_and_accessible_fallback():
    url = web_url("https://moyai.example/apps/native/", "bots/personal-access?request=7")
    assert url == "https://moyai.example/apps/native/#bots/personal-access?request=7"
    card = personal_access_card(url, "UREQUESTER")
    message = thread_message("Waiting for personal access.", "", cards=[card])
    action, = buttons(message)
    assert action["url"] == url and action["action_id"] == "moyai_review_bot_access"
    assert action["text"]["text"] == "Review personal access"
    assert "value" not in action and "confirm" not in action
    assert url in message["text"] and "original requester" in message["text"]
    assert "<@UREQUESTER>" in card["blocks"][0]["text"]["text"]
    assert web_url("", "bots/personal-access?request=7") == ""


def test_bot_secret_card_only_navigates_to_configurer_review():
    url = web_url("https://moyai.example/", "bots/secret-changes?request=8")
    message = thread_message("Waiting for a configurer.", "", cards=[bot_secret_card(url)])
    action, = buttons(message)
    assert action["url"] == url and action["action_id"] == "moyai_review_bot_secret"
    assert "value" not in action and "confirm" not in action
    assert url in message["text"] and "configurer" in message["text"]
    assert navigation_action({"type": "block_actions", "actions": [action]})


@pytest.mark.parametrize("body", [b"", b"payload=[]", b"payload=null", b"payload=%7B", b"payload=%7B%7D&payload=%7B%7D"])
def test_shared_interaction_parser_rejects_missing_ambiguous_or_non_object_payloads(body):
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as caught:
        interaction_payload(body)
    assert caught.value.status_code == 400


def test_pr_cards_use_answer_labels_without_claiming_publication():
    cards = pr_cards(f"[Keep native commentary]({PR})\nAgain: {PR}", URL)
    assert len(cards) == 1 and cards[0]["color"] == "#5B3FD1"
    assert cards[0]["blocks"][1]["text"] == {
        "type": "plain_text", "text": "PR #495 · Keep native commentary",
    }
    actions = buttons({"attachments": cards})
    assert [item["text"]["text"] for item in actions] == ["View PR", "Open Moyai session"]
    assert actions[0]["style"] == "primary" and actions[0]["url"] == PR.lower()
    assert "style" not in actions[1] and actions[1]["url"] == URL


@pytest.mark.parametrize("answer", [
    f"`{PR}`", f"```example\n{PR}\n```", f"```{PR}", PR + "oops",
    PR.replace("github.com", "github.com.evil"), "prefix" + PR,
    "https://example.com/" + PR, "https://github.com/../moyai/pull/495",
])
def test_examples_and_invalid_pr_urls_do_not_create_cards(answer):
    assert pr_cards(answer, URL) == []


def test_card_limit_and_plain_links():
    cards = pr_cards("\n".join(f"https://github.com/owner/repo/pull/{n}" for n in range(1, 9)), "")
    assert len(cards) == 5
    assert cards[0]["blocks"][1]["text"]["text"] == "PR #1"
    assert [item["action_id"] for item in buttons({"attachments": cards})] == ["moyai_view_pr"] * 5


def test_session_route_and_long_fenced_answer():
    assert session_url("https://moyai.example/", "native", "a" * 32).endswith("/#run=" + "a" * 32)
    assert session_url("https://moyai.example", "native", "invalid").endswith("/#native")
    assert session_url("", "native") == ""
    value = thread_message("```python\n" + "x" * 3400 + "\n```", URL)
    sections = [block for block in value["blocks"] if block["type"] == "section"]
    assert all(len(block["text"]["text"]) <= 3000 for block in sections)
    assert sections[-1]["text"]["text"].endswith(f"\n```\n<{URL}|[↗︎]>")
    assert not any(block["type"] == "actions" for block in value["blocks"])
    assert sections[-1]["text"]["verbatim"] is True
    assert value["text"].endswith(URL)
    assert value["attachments"] == []


def test_empty_text_has_only_the_ambient_session_link():
    message = thread_message("", URL)
    assert message["blocks"] == [{
        "type": "section",
        "text": {"type": "mrkdwn", "text": f"<{URL}|[↗︎]>", "verbatim": True},
    }]
    assert message["text"] == "\n\nOpen session: " + URL
    assert message["attachments"] == []


def test_question_blocks_render_choices_and_precede_the_submit_action():
    from pydantic_ai.messages import ToolCallPart
    from pydantic_ai_harness.ask_user import AskUserRequest

    request = AskUserRequest.from_tool_call(ToolCallPart("ask_user_question", {"questions": [
        {
            "header": "Color", "question": "Choose a color?",
            "options": [{"label": "Red"}, {"label": "Blue", "description": "x" * 100}],
        },
        {
            "header": "Sizes", "question": "Choose sizes?", "multi_select": True,
            "options": [{"label": "S"}, {"label": "M"}, {"label": "L"}],
        },
    ]}, tool_call_id="questions"))
    questions = SlackQuestions.blocks([request])
    choices = [block["elements"][0] for block in questions if block["type"] == "actions"]
    assert [choice["type"] for choice in choices] == ["radio_buttons", "checkboxes"]
    assert [option["value"] for option in choices[0]["options"]] == ["0", "1"]
    assert len(choices[0]["options"][1]["description"]["text"]) == 75
    assert choices[0]["options"][1]["description"]["text"].endswith("…")
    assert choices[1]["options"][-1]["value"] == "2"
    assert [block["block_id"] for block in questions if block["type"] == "actions"] == [
        "moyai_question:0", "moyai_question:1",
    ]

    stacked = SlackQuestions.blocks([request, request])
    assert [block["block_id"] for block in stacked if block["type"] == "actions"] == [
        f"moyai_question:{index}" for index in range(4)
    ]

    submit = SlackQuestions.submit("turn-123")
    message = thread_message("Moyai needs your response.", URL, questions=questions, controls=[submit])
    assert message["blocks"][1:5] == questions
    assert message["blocks"][-1]["type"] == "actions"
    assert message["blocks"][-1]["elements"] == [submit]
    assert submit["action_id"] == SUBMIT_ACTION
    assert choices[0]["action_id"] == CHOICE_ACTION


@pytest.mark.parametrize("reference", [
    "Reference PR (not created or reviewed here): [{title}]({url}).",
    "Reference PR—not created or reviewed: [{title}]({url}).",
    "Reference PR: [{title}]({url})",
    "Reference: [{title}]({url})",
    "**PR:** [{title}]({url})",
    "- [{title}]({url})",
    "{url}",
])
def test_card_replaces_standalone_reference_line(reference):
    answer = "Both checks passed.\n\n" + reference.format(title="Keep native commentary", url=PR)
    message = thread_message(slack_text(answer), URL, cards=pr_cards(answer, URL))
    assert message["blocks"] == [{
        "type": "section",
        "text": {"type": "mrkdwn", "text": "Both checks passed.", "verbatim": True},
    }]
    assert PR.casefold() in message["text"].casefold()
    assert [item["text"]["text"] for item in buttons(message)] == ["View PR", "Open Moyai session"]
    assert message["blocks"][0]["text"]["text"] == "Both checks passed."


def test_reference_only_answer_is_a_card_without_empty_body():
    answer = f"[Changes]({PR})"
    message = thread_message(slack_text(answer), URL, cards=pr_cards(answer, URL))
    assert message["blocks"] == [] and len(message["attachments"]) == 1
    assert PR in message["text"]


def test_reference_cleanup_preserves_explanation_code_and_unrepresented_links():
    other = "https://github.com/BerriAI/moyai/pull/496"
    answer = (
        f"See [these changes]({PR}) for why cancellation is safe.\n\n"
        f"PR: [{PR}]({PR}) — do not merge until review.\n\n"
        f"```\nReference PR: {PR}\n```\n\n"
        f"Reference PR: {other}"
    )
    message = thread_message(slack_text(answer), URL, cards=pr_cards(PR, URL))
    assert message["blocks"][0]["text"]["text"] == slack_text(answer)


@pytest.mark.parametrize("product,status", [(False, "saving"), (False, "completed"), (True, "completed")])
async def test_final_cards_replace_progress_in_the_same_reply(runtime, active, slack, product, status):
    thread = await bind(slack, active)
    runtime.settings.public_url = slack.service.settings.public_url = "https://moyai.example"
    initial = await queued(runtime, active, product=product, kind="anchor", text="Working.")
    deliver = slack.service.deliver if product else lambda client, row: deliver_one(runtime, client, row)
    requests, messages, handler = transport()
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler), base_url="https://slack.test/") as client:
        await deliver(client, initial)
        async with runtime.database.sessions.begin() as db:
            turn = await db.get(Turn, active[1].id)
            turn.status = status
            turn.result = runtime.security.seal(
                f"Both checks passed.\n\nReference PR (not created or reviewed here): [Keep native commentary]({PR}).",
            )
        await (slack.service.stage() if product else stage_deliveries(runtime))
        identity = f"product-slack:{turn.id}:completed:0" if product else f"slack-answer:{turn.id}"
        async with runtime.database.sessions() as db:
            final = await db.scalar(select(Delivery).where(Delivery.identity == identity))
        await deliver(client, final)
    assert [path for path, _ in requests] == ["/chat.postMessage", "/chat.update"]
    assert len(messages) == 1 and requests[1][1]["ts"] == next(iter(messages))
    message = requests[-1][1]
    assert message["attachments"][0]["color"] == "#5B3FD1"
    assert buttons(message)[0]["text"]["text"] == "View PR"
    assert buttons(message)[-1]["url"] == f"https://moyai.example/#{thread.session_id}"
    assert "Open conversation:" not in message["text"]
    assert message["blocks"][0]["text"]["text"] == "Both checks passed."
    assert not any("Open session:" in block.get("text", {}).get("text", "") for block in message["blocks"])
    if product:
        assert "thread_ts" not in message
        assert message["metadata"]["event_payload"]["id"] == final.id
        assert message["blocks"][0]["expand"] is True
        for _path, payload in requests:
            assert payload["parse"] == "none" and payload["link_names"] is False
            assert payload["unfurl_links"] is False and payload["unfurl_media"] is False


@pytest.mark.parametrize("product", [False, True])
async def test_final_markdown_formats_inline_code_and_fences_in_delivered_reply(runtime, active, slack, product):
    thread = await bind(slack, active)
    runtime.settings.public_url = slack.service.settings.public_url = "https://moyai.example"
    code = (
        "from litellm import completion\n\n"
        "response = completion(\n"
        '    model="deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1017",\n'
        '    messages=[{"role": "user", "content": "Keep **literal** markdown."}],\n'
        ")"
    )
    answer = (
        "**Yes—LiteLLM’s current `main` supports `DeepSeek-V4.1-Flash-1017` via DeepInfra.**\n\n"
        "Use this model string with `DEEPINFRA_API_KEY` set:\n\n"
        f"```python\n{code}\n```\n\n"
        "The [LiteLLM model registry](https://example.com/models) includes **vision and reasoning**.\n"
        "Literal mentions: <@UTEST0001> <!channel>."
    )
    expected = (
        "*Yes—LiteLLM’s current `main` supports `DeepSeek-V4.1-Flash-1017` via DeepInfra.*\n\n"
        "Use this model string with `DEEPINFRA_API_KEY` set:\n\n"
        f"```\n{code}\n```\n\n"
        "The <https://example.com/models|LiteLLM model registry> includes *vision and reasoning*.\n"
        "Literal mentions: &lt;@UTEST0001&gt; &lt;!channel&gt;."
    )
    initial = await queued(runtime, active, product=product, kind="anchor", text="Working.")
    deliver = slack.service.deliver if product else lambda client, row: deliver_one(runtime, client, row)
    requests, messages, handler = transport()
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler), base_url="https://slack.test/") as client:
        await deliver(client, initial)
        async with runtime.database.sessions.begin() as db:
            turn = await db.get(Turn, active[1].id)
            turn.status = "completed"
            turn.result = runtime.security.seal(answer)
        await (slack.service.stage() if product else stage_deliveries(runtime))
        identity = f"product-slack:{turn.id}:completed:0" if product else f"slack-answer:{turn.id}"
        async with runtime.database.sessions() as db:
            final = await db.scalar(select(Delivery).where(Delivery.identity == identity))
        await deliver(client, final)

    assert [path for path, _ in requests] == ["/chat.postMessage", "/chat.update"]
    assert len(messages) == 1 and requests[-1][1]["ts"] == next(iter(messages))
    message = requests[-1][1]
    section = message["blocks"][0]
    link = f"<https://moyai.example/#{thread.session_id}|[↗︎]>"
    assert section["text"] == {"type": "mrkdwn", "text": expected + " " + link, "verbatim": True}
    assert message["text"] == expected + f"\n\nOpen session: https://moyai.example/#{thread.session_id}"
    assert message["attachments"] == []
    assert buttons(message) == []
    assert requests[0][1]["unfurl_links"] is False and requests[0][1]["unfurl_media"] is False
    if product:
        assert section["expand"] is True
        for _path, payload in requests:
            assert payload["parse"] == "none" and payload["link_names"] is False
            assert payload["unfurl_links"] is False and payload["unfurl_media"] is False


@pytest.mark.parametrize("product", [False, True])
async def test_progress_uses_ambient_session_link_and_final_clears_old_attachments(
    runtime, active, slack, monkeypatch, product,
):
    await bind(slack, active)
    runtime.settings.public_url = slack.service.settings.public_url = "https://moyai.example"
    if product:
        from moyai.product_slack_models import ProductSlackBinding
        async with runtime.database.sessions.begin() as db:
            (await db.get(ProductSlackBinding, active[0].id)).source_run_id = "a" * 32

    async def progress(*_):
        return {"messages": [{"id": "progress-one", "text": "Reading the changes."}], "subagents": []}

    monkeypatch.setattr(runtime.work_progress, "read", progress)
    await stage_progress(runtime, product=product)
    async with runtime.database.sessions() as db:
        row = await db.scalar(select(Delivery).where(Delivery.destination.contains('"progress": true')))
    payload = json.loads(runtime.security.unseal(row.content))
    expected = "#run=" + "a" * 32 if product else "#" + active[0].id
    assert payload["blocks"][0]["text"]["text"].endswith(
        f"<https://moyai.example/{expected}|[↗︎]>"
    )
    assert not buttons(payload)
    assert payload["attachments"] == []
    # A plain legacy row must clear rich content when it edits the same timestamp.
    final = await queued(runtime, active, product=product, kind="final", text="Done.")
    assert "rich_reply" not in json.loads(final.destination)
    deliver = slack.service.deliver if product else lambda client, item: deliver_one(runtime, client, item)
    requests, _messages, handler = transport()
    async with runtime.database.sessions() as db:
        anchor = await db.scalar(select(Delivery).where(
            Delivery.id == row.id,
        ))
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler), base_url="https://slack.test/") as client:
        await deliver(client, anchor)
        async with runtime.database.sessions.begin() as db:
            (await db.get(Turn, active[1].id)).status = "completed"
        await deliver(client, final)
    assert requests[-1][0] == "/chat.update"
    assert requests[-1][1]["attachments"] == [] and requests[-1][1]["blocks"] == []


async def test_product_long_answer_has_one_card_and_preserves_approval_controls(runtime, active, slack):
    await bind(slack, active)
    slack.service.settings.public_url = "https://moyai.example"
    async with runtime.database.sessions.begin() as db:
        turn = await db.get(Turn, active[1].id)
        turn.status = "completed"
        turn.result = runtime.security.seal("First paragraph.\n" * 400 + f"\n[Changes]({PR})")
    await slack.service.stage()
    async with runtime.database.sessions() as db:
        rows = list(await db.scalars(select(Delivery).where(
            Delivery.identity.startswith(f"product-slack:{turn.id}:completed:"),
        ).order_by(Delivery.identity)))
    contents = [json.loads(runtime.security.unseal(row.content)) for row in rows]
    assert len(contents) == 1
    assert sum(len(item.get("attachments", [])) for item in contents) == 1
    assert contents[0]["attachments"]
    assert PR.casefold() in contents[0]["text"].casefold()  # Accessible fallback still has the destination.
    control = {"type": "button", "action_id": "moyai_native_approve", "value": "turn", "style": "primary",
               "text": {"type": "plain_text", "text": "Approve"}}
    decline = {"type": "button", "action_id": "moyai_native_decline", "value": "turn",
               "text": {"type": "plain_text", "text": "Decline"}}
    message = thread_message("Approval required.", URL, controls=[control, decline])
    assert buttons(message) == [control, decline]
    assert message["blocks"][0]["text"]["text"].endswith(f"<{URL}|[↗︎]>")
    assert message["blocks"][-1]["elements"] == buttons(message)
    assert message["attachments"] == []


async def test_signed_navigation_ack_does_not_create_a_turn(runtime):
    runtime.settings.slack_signing_secret = SecretStr("local-signature")
    runtime.settings.slack_team_id = "TTEST"
    payload = {"type": "block_actions", "team": {"id": "TTEST"}, "actions": [
        {"type": "button", "action_id": "moyai_open_session"},
    ]}
    async def send(client, value, signed=True):
        body = urlencode({"payload": json.dumps(value)}).encode()
        stamp = str(int(time.time()))
        signature = "v0=" + hmac.new(b"local-signature", b"v0:" + stamp.encode() + b":" + body, hashlib.sha256).hexdigest()
        return await client.post("/hooks/slack/interactions", content=body, headers={
            "x-slack-request-timestamp": stamp, "x-slack-signature": signature if signed else "invalid",
        })
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(runtime, run_dispatcher=False)), base_url="http://test",
    ) as client:
        assert (await send(client, payload)).status_code == 200
        assert (await send(client, payload, signed=False)).status_code == 401
        assert (await send(client, {**payload, "team": {"id": "TOTHER"}})).status_code == 403
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Turn)) == 0
    assert not navigation_action({**payload, "actions": [{"type": "button", "action_id": []}]})


async def test_product_navigation_does_not_enter_approval_or_agent_path(slack):
    await slack.service.interact({
        "type": "block_actions", "team": {"id": "TTEST0001"}, "user": {"id": "UTEST0001"},
        "actions": [{"type": "button", "action_id": "moyai_view_pr"}],
    })


async def mention_context(runtime, active, thread, text, **source_changes):
    """Persist the same authored text/provenance pair that admission records."""
    from moyai.models import Message, MessageSource, new_id
    identity = new_id()
    async with runtime.database.sessions.begin() as db:
        db.add(Message(
            identity=identity, session_id=active[0].id, turn_id=active[1].id,
            author_id=active[1].actor_id, role='user', content=runtime.security.seal(text),
        ))
        await db.flush()
        db.add(MessageSource(message_identity=identity, kind='slack', data=runtime.security.seal({
            'kind': 'slack', 'team_id': thread.team_id, 'channel_id': thread.channel_id,
            'thread_ts': thread.thread_ts, **source_changes,
        })))


@pytest.mark.parametrize('lane', ['final', 'progress', 'web'])
async def test_every_product_delivery_lane_preserves_mention_policy(runtime, active, slack, monkeypatch, lane):
    from moyai.models import Message, MessageSource
    thread = await bind(slack, active)
    person, other, bot = 'U0BTBPXJWPM', 'UOTHER001', 'UBOT00001'
    await mention_context(runtime, active, thread, f'Send to <@{person}|Jordan> and <@{bot}>.')
    for user, name in [(other, 'Another person'), (bot, 'Moyai')]:
        slack.service.store.execute('INSERT INTO slack_mention_names VALUES(?,?,?,?)',
                                    (thread.team_id, user, name, 9999999999))
    answer = (
        f'Sent the image link to <@{person}> via DM. <@{other}|not a verified name> <@{bot}> '
        f'<!channel> <!here> <@UUNKNOWN1> `<@{person}>`'
    )
    expected = (
        f'Sent the image link to <@{person}> via DM. @Another person @Moyai '
        f'&lt;!channel&gt; &lt;!here&gt; &lt;@UUNKNOWN1&gt; `&lt;@{person}&gt;`'
    )
    if lane == 'progress':
        async def progress(*_):
            return {'messages': [{'id': 'mention-progress', 'text': answer}], 'subagents': []}
        monkeypatch.setattr(runtime.work_progress, 'read', progress)
        await stage_progress(runtime, product=True)
        identity = f'product-slack:{active[1].id}:commentary'
    elif lane == 'web':
        async with runtime.database.sessions.begin() as db:
            message = await db.scalar(select(Message).where(Message.turn_id == active[1].id).order_by(Message.id))
            message.content = runtime.security.seal(answer)
            source = await db.get(MessageSource, message.identity)
            source.mirror = True
            identity = f'product-slack:{active[1].id}:web-input:{message.identity}:0:0'
        await slack.service.stage_web_inputs()
    else:
        async with runtime.database.sessions.begin() as db:
            turn = await db.get(Turn, active[1].id)
            turn.status, turn.result = 'completed', runtime.security.seal(answer)
        await slack.service.stage()
        identity = f'product-slack:{active[1].id}:completed:0'
    async with runtime.database.sessions() as db:
        row = await db.scalar(select(Delivery).where(Delivery.identity == identity))
    assert row is not None
    requests, _, handler = transport()
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler), base_url='https://slack.test/') as client:
        await slack.service.deliver(client, row)
    assert len(requests) == 1
    payload = requests[0][1]
    assert expected in payload['text']
    if lane != 'web':
        assert expected in payload['blocks'][0]['text']['text']
    assert payload['parse'] == 'none' and payload['link_names'] is False
    assert payload['unfurl_links'] is False and payload['unfurl_media'] is False


@pytest.mark.parametrize('source_changes,text', [
    ({'team_id': 'TOTHER001'}, '<@U0BTBPXJWPM>'),
    ({'channel_id': 'COTHER001'}, '<@U0BTBPXJWPM>'),
    ({'thread_ts': '1792100000.999'}, '<@U0BTBPXJWPM>'),
    ({'deleted': True}, '<@U0BTBPXJWPM>'),
    ({'kind': 'web'}, '<@U0BTBPXJWPM>'),
    ({'edited_in': 'web'}, '<@U0BTBPXJWPM>'),
    ({}, '`<@U0BTBPXJWPM>`'),
    ({}, '```\n<@U0BTBPXJWPM>\n```'),
    ({}, '&lt;@U0BTBPXJWPM&gt;'),
])
async def test_reply_does_not_grant_ping_from_wrong_destination_or_examples(
    runtime, active, slack, source_changes, text,
):
    thread = await bind(slack, active)
    await mention_context(runtime, active, thread, text, **source_changes)
    async with runtime.database.sessions.begin() as db:
        turn = await db.get(Turn, active[1].id)
        turn.status, turn.result = 'completed', runtime.security.seal('Sent to <@U0BTBPXJWPM>.')
    await slack.service.stage()
    async with runtime.database.sessions() as db:
        row = await db.scalar(select(Delivery).where(Delivery.identity == f'product-slack:{turn.id}:completed:0'))
    assert 'Sent to &lt;@U0BTBPXJWPM&gt;.' in json.loads(runtime.security.unseal(row.content))['text']


@pytest.mark.parametrize('product', [False, True])
async def test_unmentioned_recipient_is_readable_without_pinging(runtime, active, slack, product):
    from moyai.models import User
    thread = await bind(slack, active)
    person = 'U0BTBPXJWPM'
    runtime.settings.slack_team_id = thread.team_id
    slack.service.store.execute('INSERT INTO slack_mention_names VALUES(?,?,?,?)',
                               (thread.team_id, person, 'Jordan Lee', 9999999999))
    async with runtime.database.sessions.begin() as db:
        user = await db.get(User, active[1].actor_id)
        user.slack_user_id, user.display_name = person, 'Jordan Lee'
        turn = await db.get(Turn, active[1].id)
        turn.status, turn.result = 'completed', runtime.security.seal(f'Sent the image link to <@{person}> via DM.')
    await (slack.service.stage() if product else stage_deliveries(runtime))
    identity = f'product-slack:{turn.id}:completed:0' if product else f'slack-answer:{turn.id}'
    async with runtime.database.sessions() as db:
        row = await db.scalar(select(Delivery).where(Delivery.identity == identity))
    value = json.loads(runtime.security.unseal(row.content))
    assert value['text'].startswith('Sent the image link to @Jordan Lee via DM.')
    assert '<@' not in value['text']


async def test_profile_failure_keeps_allowed_mentions_and_does_not_block_staging(runtime, active, slack, monkeypatch):
    thread = await bind(slack, active)
    await mention_context(runtime, active, thread, '<@U0BTBPXJWPM>')

    async def unavailable(*_):
        raise TimeoutError('profile cache unavailable')
    monkeypatch.setattr(slack.service.mention_names, 'names', unavailable)
    async with runtime.database.sessions.begin() as db:
        turn = await db.get(Turn, active[1].id)
        turn.status, turn.result = 'completed', runtime.security.seal('<@U0BTBPXJWPM> <@UUNKNOWN1>')
    await slack.service.stage()
    async with runtime.database.sessions() as db:
        row = await db.scalar(select(Delivery).where(Delivery.identity == f'product-slack:{turn.id}:completed:0'))
    assert json.loads(runtime.security.unseal(row.content))['text'].startswith('<@U0BTBPXJWPM> &lt;@UUNKNOWN1&gt;')

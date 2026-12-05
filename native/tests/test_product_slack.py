"""Signed local intake + real local HTTP receiver. No external Slack messages.

These protocol tests supplement the parent's integrated product deployment proof.
"""

import hashlib
import hmac
import json
import threading
import time
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy import select
from test_product_connections import bridge as canonical_connections

from moyai.models import Delivery, ProductTurnAuthority, SlackThread, Turn, new_id
from moyai.product_identity import ProductGrant, ProductPrincipal
from moyai.product_slack import ProductSlack
from moyai.product_slack_models import ProductSlackBinding
from moyai.slack_questions import CHOICE_ACTION, SUBMIT_ACTION

bridge = canonical_connections


@pytest_asyncio.fixture
async def slack(runtime, actor, bridge):
    from app.coordinator_handoff import initialize_schema

    initialize_schema(bridge.store)
    settings = bridge.settings
    settings.slack_bot_enabled = True
    settings.slack_thread_chat_enabled = True
    settings.slack_dm_enabled = True
    settings.slack_session_users = "*"
    settings.slack_signing_secret = "local-slack-signature"
    bridge.connectors.save("slack", {
        "access_token": "synthetic-user-token",
        "bot": {
            "access_token": "synthetic-bot-token", "bot_user_id": "UBOT00001", "app_id": "ADEV00001",
            "team": {"id": "TTEST0001"}, "scope": "chat:write",
        },
    }, "Local Slack")
    grant = ProductGrant(actor.id, "a" * 64)
    authority = {"current": True}

    async def require_current(value):
        if not authority["current"] or value != grant:
            raise HTTPException(401, "Revoked local grant.")
        return ProductPrincipal(
            actor.id, "slack", "slack", "", "Local sender", "member", True, grant.authority_version,
        )

    async def individual_for_admission(_db, value):
        await require_current(value)
        # This protocol fixture is an unlinked Slack sender, not a Dot owner.
        raise HTTPException(403, "No verified individual is linked to this local sender.")

    actor.product_grant = grant
    runtime.product = SimpleNamespace(
        store_proxy=bridge.store, security=bridge.security, settings=settings,
        identity=SimpleNamespace(
            require_current=require_current, individual_for_admission=individual_for_admission,
        ),
    )
    runtime.product_connections = bridge
    service = ProductSlack(runtime)
    runtime.product_slack = service
    yield SimpleNamespace(service=service, grant=grant, authority=authority, runtime=runtime)
    runtime.product = None


@pytest.fixture
def receiver():
    requests = []
    outcome = {"drop": False, "hold": False}
    entered, release = threading.Event(), threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["content-length"])))
            requests.append(body)
            entered.set()
            if outcome["hold"]:
                assert release.wait(5)
            if outcome["drop"]:
                self.close_connection = True
                return
            value = json.dumps({"ok": True, "channel": body["channel"], "ts": "1792100000.001"}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(value)))
            self.end_headers()
            self.wfile.write(value)

        def do_GET(self):
            messages = [{
                "ts": "1792100000.001", "metadata": body["metadata"],
            } for body in requests]
            value = json.dumps({"ok": True, "messages": messages}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(value)))
            self.end_headers()
            self.wfile.write(value)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield SimpleNamespace(
        url=f"http://127.0.0.1:{server.server_port}/", requests=requests, outcome=outcome,
        entered=entered, release=release,
    )
    release.set()
    server.shutdown()
    thread.join()
    server.server_close()


async def bind(slack, active):
    session, turn, _ = active
    runtime, service = slack.runtime, slack.service
    bot = service.installation()
    async with runtime.database.sessions.begin() as db:
        current = await db.get(type(session), session.id)
        current.surface, current.visibility = "slack", "shared"
        db.add(ProductTurnAuthority(
            turn_id=turn.id, actor_id=turn.actor_id, authority_version=slack.grant.authority_version,
        ))
        thread = SlackThread(
            id=new_id(), session_id=session.id, team_id="TTEST0001",
            channel_id="CTEST0001", thread_ts="1792100000.000",
        )
        db.add(thread)
        binding = ProductSlackBinding(
            session_id=session.id, requester_id=turn.actor_id, team_id=thread.team_id,
            channel_id=thread.channel_id, thread_ts=thread.thread_ts,
            started_ts=thread.thread_ts, connection_authority=bot["authority"],
            delivery_after="2026-01-01T00:00:00+00:00",
        )
        db.add(binding)
    return thread


async def queued(slack, active):
    thread = await bind(slack, active)
    await slack.service.queue(active[1], thread, "test", {"text": "Local-only delivery."})
    async with slack.runtime.database.sessions() as db:
        return await db.scalar(select(Delivery))


async def stage_failed_turn(slack, active, error):
    thread = await bind(slack, active)
    async with slack.runtime.database.sessions.begin() as db:
        turn = await db.get(Turn, active[1].id)
        turn.status = "failed"
        turn.error = error
        turn.finished_at = datetime.now(UTC).isoformat()
        binding = await db.get(ProductSlackBinding, turn.session_id)
        binding.delivery_after = "2020-01-01T00:00:00+00:00"
    await slack.service.stage()
    async with slack.runtime.database.sessions() as db:
        rows = list(await db.scalars(select(Delivery).where(Delivery.turn_id == active[1].id)))
    return thread, {row.identity.rsplit(":", 1)[-1]: row for row in rows}



def event_payload(event_id, event):
    return {
        "type": "event_callback", "team_id": "TTEST0001", "event_id": event_id, "event": event,
    }


async def post_signed_event(client, payload, *, valid=True, dot=False, secret=b"local-slack-signature"):
    body = json.dumps(payload).encode()
    stamp = str(int(time.time()))
    signature = "v0=" + hmac.new(
        secret, b"v0:" + stamp.encode() + b":" + body, hashlib.sha256,
    ).hexdigest()
    if not valid:
        signature = "v0=invalid"
    return await client.post(
        "/hooks/slack/dot/events" if dot else "/hooks/slack/events", content=body,
        headers={"x-slack-request-timestamp": stamp, "x-slack-signature": signature},
    )


def test_strip_links_removes_only_matching_artifact_links():
    from moyai.slack_file_delivery import SlackFileDelivery

    value = SlackFileDelivery.strip_links(
        "![relative](/api/files/relative)\n"
        "[absolute](https://moyai.test/api/files/absolute)\n"
        "[plain](/api/files/plain)\n"
        "[keep](/api/files/other)\n\n\n",
        ["relative", "absolute", "plain"],
        "https://moyai.test/",
    )

    assert value == "\n\n[keep](/api/files/other)"


async def question_interaction(slack, active, actor, monkeypatch):
    from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
    from pydantic_ai.messages import ToolCallPart

    thread = await bind(slack, active)
    call = ToolCallPart("ask_user_question", {"questions": [
        {"header": "Color", "question": "Choose a color?", "options": [{"label": "Red"}, {"label": "Blue"}]},
        {
            "header": "Sizes", "question": "Choose sizes?", "multi_select": True,
            "options": [{"label": "S"}, {"label": "M"}, {"label": "L"}],
        },
    ]}, tool_call_id="ask-call")
    pending = DeferredToolRequests(calls=[call])
    async with slack.runtime.database.sessions.begin() as db:
        turn = await db.get(Turn, active[1].id)
        turn.status = "waiting"
        turn.conversation = slack.runtime.security.seal(
            ConversationTypeAdapter.dump_json(Conversation(deferred_tool_requests=pending)).decode(),
        )
        (await db.get(type(active[0]), active[0].id)).status = "waiting"

    async def same_actor(team, user):
        assert team == thread.team_id and user == "UTEST0001"
        return actor, None

    monkeypatch.setattr(slack.service, "actor", same_actor)
    await slack.service.stage()
    async with slack.runtime.database.sessions.begin() as db:
        delivery = await db.scalar(select(Delivery).where(
            Delivery.identity == f"product-slack:{active[1].id}:waiting:0",
        ))
        content = json.loads(slack.runtime.security.unseal(delivery.content))
        assert "/answer" not in content["text"] and "Choices:" not in content["text"]
        assert content["text"].startswith("Moyai needs your response.")
        elements = [
            element for block in content["blocks"] if block["type"] == "actions"
            for element in block["elements"]
        ]
        assert [element["type"] for element in elements if element.get("action_id") == CHOICE_ACTION] == [
            "radio_buttons", "checkboxes",
        ]
        submit = next(element for element in elements if element.get("action_id") == SUBMIT_ACTION)
        assert submit["text"]["text"] == "Submit answer" and submit["value"] == active[1].id
        delivery.status = "sent"
        delivery.receipt = slack.runtime.security.seal({
            "ok": True, "channel": thread.channel_id, "ts": "1792100000.001",
        })
    payload = {
        "team": {"id": thread.team_id}, "channel": {"id": thread.channel_id}, "user": {"id": "UTEST0001"},
        "message": {"thread_ts": thread.thread_ts, "ts": "1792100000.001"},
        "actions": [{"action_id": SUBMIT_ACTION, "value": active[1].id, "action_ts": "1792100000.002"}],
    }
    return thread, call, payload

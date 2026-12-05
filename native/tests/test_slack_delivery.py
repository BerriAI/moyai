"""Slack protocol tests with a transport double; these are not live Slack proof."""

import json
from urllib.parse import parse_qsl

import httpx
import pytest

from moyai.models import Delivery, new_id


async def make_delivery(runtime, active):
    session, turn, _ = active
    async with runtime.database.sessions.begin() as db:
        delivery = Delivery(
            id=new_id(), identity="one-delivery", session_id=session.id, turn_id=turn.id,
            destination=json.dumps({"channel": "CTEST", "thread_ts": "123.456"}),
            content=runtime.security.seal("Verified result."),
        )
        db.add(delivery)
    return delivery


async def test_file_rejection_preserves_safe_provider_error_before_upload():
    from unittest.mock import AsyncMock

    from agentchat.models import UploadFile

    from moyai.slack_file_delivery import SlackFileDelivery

    before = AsyncMock()
    for code, expected in [("missing_scope", "missing_scope"), ("invalid_arguments", "invalid_arguments"),
                           ("private token value", "unknown_error")]:
        async def handle(request, code=code):
            assert request.url.path == "/files.getUploadURLExternal"
            return httpx.Response(200, json={"ok": False, "error": code})
        async with httpx.AsyncClient(transport=httpx.MockTransport(handle), base_url="https://slack.test/") as client:
            with pytest.raises(ValueError, match=f"files.getUploadURLExternal rejected the upload: {expected}"):
                await SlackFileDelivery.send(client, SlackFileDelivery.content(
                    UploadFile(filename="debug.json", content=b"{}"), after="failure"),
                    {"channel": "CTEST", "thread_ts": "1.2"}, objects=AsyncMock(), headers=None, before_send=before)


async def test_file_upload_uses_form_data_for_upload_url(monkeypatch):
    from unittest.mock import AsyncMock

    from agentchat.channels.slack import files
    from agentchat.models import UploadFile

    from moyai.slack_file_delivery import SlackFileDelivery

    file_content = b'{"trace":true}'
    events = []

    async def upload_bytes(url, raw):
        events.append(("upload_bytes", url, raw))

    monkeypatch.setattr(files, "upload_bytes", upload_bytes)

    async def handle(request):
        method = request.url.path.rsplit("/", 1)[-1]
        if method == "files.getUploadURLExternal":
            assert request.headers["content-type"].startswith("application/x-www-form-urlencoded")
            assert dict(parse_qsl(request.content.decode(), strict_parsing=True)) == {
                "filename": "debug.json",
                "length": str(len(file_content)),
            }
            events.append(method)
            return httpx.Response(200, json={
                "ok": True,
                "file_id": "F1",
                "upload_url": "https://files.slack.com/upload/v1/F1",
            })
        if method == "files.completeUploadExternal":
            assert request.headers["content-type"].startswith("application/json")
            payload = json.loads(request.content)
            assert payload["channel_id"] == "CTEST"
            assert payload["thread_ts"] == "1.2"
            assert payload["files"] == [{"id": "F1", "title": "debug.json"}]
            events.append(method)
            return httpx.Response(200, json={
                "ok": True,
                "files": [{"id": "F1", "permalink": "https://slack.test/files/F1"}],
            })
        raise AssertionError(f"Unexpected Slack API method: {method}")

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handle),
        base_url="https://slack.test/",
    ) as client:
        receipt = await SlackFileDelivery.send(
            client,
            SlackFileDelivery.content(
                UploadFile(filename="debug.json", content=file_content, title="debug.json"),
                after="failure",
            ),
            {"channel": "CTEST", "thread_ts": "1.2"},
            objects=AsyncMock(),
            headers=None,
            before_send=AsyncMock(),
        )

    assert events == [
        "files.getUploadURLExternal",
        ("upload_bytes", "https://files.slack.com/upload/v1/F1", file_content),
        "files.completeUploadExternal",
    ]
    assert receipt == {"files": [{"id": "F1", "permalink": "https://slack.test/files/F1"}]}

"""Google SDK HTTP substitution through Moyai's actual personal OAuth routes."""
import json
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest_asyncio
import requests
from app import google_apps
from test_personal_oauth import finish
from test_personal_oauth import oauth as oauth  # noqa: PLC0414 - explicit pytest fixture re-export

from moyai import personal_oauth
from moyai.contracts import NewSession
from moyai.dot_models import DotSlackConversation
from moyai.models import Connection

CLIENT_ID = "google-test-client"
ACCESS = "synthetic-google-access-token"
REFRESH = "synthetic-google-refresh-token"
SUBJECT = "google-subject-123"


@pytest_asyncio.fixture
async def google_oauth(runtime, oauth, monkeypatch):
    runtime.product_automations = None
    settings = runtime.product_connections.settings
    settings.google_apps_client_id = CLIENT_ID
    settings.google_apps_client_secret = "synthetic-client-secret"
    backend = SimpleNamespace(queue=[], requests=[])

    def send(session, request, **kwargs):
        backend.requests.append(request)
        assert request.url in {google_apps.TOKEN_URL, google_apps.USERINFO_URL}
        payload = backend.queue.pop(0)
        response = requests.Response()
        response.status_code = 200
        response.url = request.url
        response.request = request
        response.headers["Content-Type"] = "application/json"
        response._content = json.dumps(payload).encode()
        return response

    monkeypatch.setattr(requests.Session, "send", send)
    yield oauth[0], backend


def authorize(backend, provider, *, subject=SUBJECT, refresh: str | None = REFRESH, email="owner@example.test"):
    tokens = {
        "access_token": ACCESS, "token_type": "Bearer", "expires_in": 3600,
        "scope": " ".join([*google_apps.IDENTITY_SCOPES, *google_apps.SCOPES[provider]]),
    }
    if refresh:
        tokens["refresh_token"] = refresh
    backend.queue.extend([tokens, {"sub": subject, "email": email, "email_verified": True}])


async def connect(client, backend, provider, *, proactive=True):
    started = await client.post(
        f"/api/personal-connections/{provider}/oauth", json={"use_proactively": proactive},
    )
    assert started.status_code == 200, started.text
    params = parse_qs(urlsplit(started.json()["url"]).query)
    authorize(backend, provider)
    response = await finish(client, params, provider)
    assert response.status_code == 303 and "personal_connection=success" in response.headers["location"]
    return params


@pytest_asyncio.fixture
async def google_dot(runtime, actor, google_oauth):
    client, backend = google_oauth
    for provider in ("gmail", "google_calendar"):
        await connect(client, backend, provider)
    dot_id = await runtime.database.dots.open(actor)
    # Slack Dot conversations deliberately use private/web execution authority.
    # Only the persisted root mapping distinguishes them from ordinary chats.
    root = await runtime.database.create_session(actor, NewSession(visibility="private"))
    async with runtime.database.sessions.begin() as db:
        db.add(DotSlackConversation(session_id=root.id, dot_session_id=dot_id))
    return SimpleNamespace(
        dot=dot_id, slack=root.id, client=client, backend=backend,
        ids={provider: personal_oauth.connection_id(actor.id, provider) for provider in ("gmail", "google_calendar")},
    )


async def change_google_account(runtime, client, identity, change, provider="gmail"):
    if change == "off":
        async with runtime.database.sessions() as db:
            revision = (await db.get(Connection, identity)).revision
        response = await client.patch(f"/api/personal-connections/{provider}/attention", json={
            "revision": revision, "use_proactively": False,
        })
        assert response.status_code == 200, response.text
    elif change == "disabled":
        async with runtime.database.sessions.begin() as db:
            account = await db.get(Connection, identity)
            account.enabled = False
            account.revision += 1
    else:
        assert change == "disconnected"
        response = await client.delete(f"/api/personal-connections/{provider}")
        assert response.status_code == 200

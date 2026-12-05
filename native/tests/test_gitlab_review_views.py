"""Supplementary real-adapter protocol/ACL checks; not actual-app/model E2E proof."""

from __future__ import annotations

import copy
from types import SimpleNamespace
from urllib.parse import urlsplit

import httpx
import pytest
from app.gitlab import GitLab
from fastapi import HTTPException

from moyai.contracts import Grant, NewMessage, NewSession, RunScope
from moyai.links import LinkInput
from moyai.models import Turn
from moyai.pr_publications import (
    PRPublication,
    creation_receipt,
    publication_identity,
)
from moyai.product_connections import ProductConnections
from moyai.pull_requests import PullRequestService, parse_pr_url
from moyai.reporting.analytics_service import unique_publications
from moyai.slack_messages import pr_cards, without_pr_references

ORIGIN = "https://gitlab.example"
PROJECT = "team/subgroup/project"
URL = f"{ORIGIN}/{PROJECT}/-/merge_requests/12"
HEAD, BASE = "a" * 40, "b" * 40
STAMP = "2026-11-13T01:00:00+00:00"


def grant(origin=ORIGIN, project_id=7):
    return Grant(
        "abcdef12-0000-0000-0000-000000000001", "gitlab", 3, "", read_only=False,
        policy={"require_approval": False, "product": {
            "provider": "gitlab", "base_url": origin, "repository_id": project_id,
        }},
    )


def mr(**changes):
    return {
        "id": 101, "iid": 12, "project_id": 7, "source_project_id": 7, "target_project_id": 7,
        "web_url": URL, "title": "GitLab review", "description": "A real adapter response.",
        "state": "opened", "draft": False, "sha": HEAD,
        "diff_refs": {"base_sha": BASE, "head_sha": HEAD, "start_sha": BASE},
        "source_branch": "feature", "target_branch": "main", "changes_count": "1",
        "author": {"username": "author"}, "created_at": STAMP, "updated_at": STAMP,
        "merged_at": None, **changes,
    }


class CanonicalAccounts:
    # Use the actual read credential wrapper; only source-account resolution and
    # issuance are synthetic in this supplementary protocol/ACL fixture.
    read_credentials = ProductConnections.read_credentials
    _credential_lock = ProductConnections._credential_lock

    def __init__(self, actor, provider, selected):
        import asyncio

        self.actor, self.grant, self.available = actor, selected, True
        self.credentials_read = 0
        self.connectors = SimpleNamespace(gitlab=provider, locks={"gitlab": asyncio.Lock()})
        self.execution = SimpleNamespace(call=self.call)

    async def resolve_grants(self, actor_id, selections, **kwargs):
        if not self.available:
            raise PermissionError("Revoked")
        return [copy.deepcopy(self.grant)] if actor_id == self.actor.id and self.grant.id in selections else []

    async def _credentials(self, selected, *, write=False):
        assert selected == self.grant and not write and self.available
        self.credentials_read += 1
        return {"access_token": "test-private-token", "base_url": ORIGIN, "repository_ids": [7]}

    async def call(self, operation, *, authorize=None, recheck=False):
        if authorize:
            await authorize()
        result = await operation(self.connectors)
        if recheck and authorize:
            await authorize()
        return result


@pytest.fixture
async def connected(runtime, actor, monkeypatch):
    calls = []
    data = {
        "project": {"id": 7, "path_with_namespace": PROJECT, "web_url": f"{ORIGIN}/{PROJECT}", "visibility": "private"},
        "mr": mr(),
        "diffs": [{"old_path": "a.txt", "new_path": "a.txt", "diff": "@@ -1 +1 @@\n-old\n+new\n"}],
        "discussions": [{"id": "discussion", "notes": [{
            "id": 55, "body": "Please check", "author": {"username": "reviewer"}, "created_at": STAMP,
            "position": {"new_path": "a.txt", "new_line": 1}, "resolved": True,
        }]}],
        "commits": [{"id": HEAD, "message": "Change", "author_name": "Author", "committed_date": STAMP}],
        "pipelines": [
            {"id": 91, "sha": HEAD, "status": "failed", "ref": "feature", "web_url": f"{ORIGIN}/{PROJECT}/-/pipelines/91"},
            {"id": 90, "sha": "c" * 40, "status": "success"},
        ],
    }
    callback = {"during": None}

    def handler(request):
        calls.append(request)
        assert request.url.host == urlsplit(data["project"]["web_url"]).hostname
        assert request.headers["private-token"] == "test-private-token"
        path = request.url.path
        if path == "/api/v4/projects/7":
            return httpx.Response(200, json=data["project"])
        if path == "/api/v4/projects/7/merge_requests/12":
            if callback["during"]:
                callback["during"]()
            return httpx.Response(200, json=data["mr"])
        key = path.rsplit("/", 1)[-1]
        assert key in data and request.url.params["per_page"] == "100"
        return httpx.Response(200, json=data[key])

    monkeypatch.setattr("app.gitlab.GitLabTransport", lambda **kwargs: httpx.MockTransport(handler))
    provider = GitLab(None, None, SimpleNamespace(gitlab_allow_loopback_http=False), None)
    accounts = CanonicalAccounts(actor, provider, grant())
    session = await runtime.database.create_session(actor, NewSession(visibility="private"))
    turn = await runtime.admission.submit(actor, session.id, NewMessage(prompt=URL, request_key="review"))
    async with runtime.database.sessions.begin() as db:
        row = await db.get(Turn, turn.id)
        row.connections = '["' + accounts.grant.id + '"]'
    runtime.product_connections = accounts
    service = PullRequestService(runtime)
    return SimpleNamespace(
        service=service, session=session, turn=turn, accounts=accounts, data=data,
        calls=calls, callback=callback, runtime=runtime, actor=actor,
    )


@pytest.mark.parametrize("url", [
    URL.replace("https:", "http:"), URL.replace("gitlab.example", "user@ gitlab.example"),
    URL.replace("gitlab.example", "user:secret@gitlab.example"), URL.replace("gitlab.example", "@gitlab.example"),
    URL.replace("subgroup", ".."), URL.replace("subgroup", "%2e%2e"), URL + "/diffs",
    URL.replace("/12", "/0"), URL.replace("/12", "/123456789012"), URL + "\nsecret",
])
def test_rejects_ambiguous_gitlab_links(url):
    with pytest.raises(HTTPException):
        parse_pr_url(url)


def test_nested_project_url_normalization_keeps_case_and_existing_github_shape():
    pr = parse_pr_url(URL + "?tab=diffs#note_55")
    assert (pr.provider, pr.origin, pr.repository, pr.number, pr.url) == ("gitlab", ORIGIN, PROJECT, 12, URL)
    assert LinkInput(kind="pull_request", url=URL).title == PROJECT + " !12"
    assert parse_pr_url("https://github.com/Owner/Repo/pull/12").url == "https://github.com/owner/repo/pull/12"


def test_slack_mr_cards_use_linked_identity_without_claiming_creation():
    cards = pr_cards(f"[Review changes]({URL})\nAgain: {URL}", "")
    assert len(cards) == 1
    assert cards[0]["blocks"][1]["text"]["text"] == "MR !12 · Review changes"
    button = cards[0]["blocks"][-1]["elements"][0]
    assert button["text"]["text"] == "View MR" and button["url"] == URL
    assert without_pr_references(f"MR: <{URL}>\nUseful explanation", cards) == "Useful explanation"
    assert pr_cards(f"`{URL}`", "") == []


def creation(value=None, selected=None):
    selected = selected or grant()
    scope = RunScope("s", "t", "u", "model", [selected])
    receipt = creation_receipt(
        scope, "gitlab_abcdef12_create_merge_request", {"repository_id": 7},
        value if value is not None else mr(), STAMP,
    )
    return receipt


@pytest.mark.parametrize("changes", [
    {"iid": 13}, {"project_id": 8}, {"source_project_id": 8}, {"id": True},
    {"draft": True}, {"state": "merged"}, {"created_at": "invalid"},
    {"web_url": URL.replace(ORIGIN, "https://other.example")},
])
def test_creation_rejects_unverified_receipts(changes):
    assert creation(mr(**changes)) is None


def test_creation_receipt_and_stable_identity_separate_providers_hosts_and_renames():
    receipt = creation()
    assert receipt and receipt.project_id == 7 and receipt.number == 12
    assert receipt.github_id is None and receipt.repository_id is None
    renamed = creation(mr(web_url=URL.replace(PROJECT, "new/team/name")))
    assert renamed and publication_identity(renamed) == publication_identity(receipt)
    other_origin = "https://second.example"
    other = creation(mr(web_url=URL.replace(ORIGIN, other_origin)), grant(other_origin))
    assert other and publication_identity(other) != publication_identity(receipt)
    rows = [
        PRPublication(id="github", actor_id="g", created_at=STAMP, url_key="github-url", number=12, github_id=101, repository_id=7),
        PRPublication(id="gitlab", actor_id="l", created_at=STAMP, url_key=publication_identity(receipt), number=12),
        PRPublication(id="renamed", actor_id="later", created_at=STAMP, url_key=publication_identity(renamed), number=12),
        PRPublication(id="other", actor_id="o", created_at=STAMP, url_key=publication_identity(other), number=12),
    ]
    assert [row.id for row in unique_publications(rows)] == ["github", "gitlab", "other"]

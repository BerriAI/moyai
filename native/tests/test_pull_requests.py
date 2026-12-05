"""Supplementary native PR HTTP/ACL tests, not actual-app/model E2E proof."""

from __future__ import annotations

from contextlib import asynccontextmanager

import httpx
import pytest
from fastapi import FastAPI, HTTPException

from moyai.models import Connection, User, new_id
from moyai.pull_requests import parse_pr_url, routes, summary, web_link

URL = "https://github.com/BerriAI/moyai/pull/465"
PR = parse_pr_url(URL)
HEAD = "a" * 40
BASE = "b" * 40


def record(**changes):
    return {
        "number": 465, "title": "Native PR viewer", "state": "open", "draft": False,
        "merged": False, "body": "Description", "user": {"login": "author", "type": "User"},
        "head": {"label": "author:feature", "sha": HEAD},
        "base": {"label": "BerriAI:main", "sha": BASE},
        "additions": 2, "deletions": 1, "changed_files": 1, "commits": 1, **changes,
    }


@asynccontextmanager
async def client_for(runtime, user, service):
    app = FastAPI()

    async def actor():
        return await runtime.database.user(user.id)

    app.include_router(routes(runtime, actor, service=service))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        yield client


async def add_connection(runtime, user, **changes):
    async with runtime.database.sessions.begin() as db:
        row = Connection(
            id=new_id(), owner_id=user.id, kind="github", name="Test account",
            credential=runtime.security.seal("test-token-only"), **changes,
        )
        db.add(row)
    return row


async def teammate(runtime):
    async with runtime.database.sessions.begin() as db:
        user = User(id=new_id(), username=new_id(), display_name="Teammate", password="unused")
        db.add(user)
    return user


@pytest.mark.parametrize("url", [
    "http://github.com/org/repo/pull/1", "https://github.com.evil.test/org/repo/pull/1",
    "https://user:password@github.com/org/repo/pull/1", "https://github.com:8443/org/repo/pull/1",
    "https://localhost/org/repo/pull/1", "https://api.github.com/repos/org/repo/pulls/1",
    "https://github.com/../repo/pull/1", "https://github.com/org/../pull/1",
    "https://github.com/org/%2e%2e/pull/1", "https://github.com/org/repo/pull/1/files",
    "https://github.com/org/repo/pull/0", "https://github.com/org/repo/pull/999999999999",
    "https://github.com/org/repo/pull/1\nHost: evil.test",
])
def test_url_validation(url):
    with pytest.raises(HTTPException) as error:
        parse_pr_url(url)
    assert error.value.status_code == 422


def test_normalization_and_real_states():
    assert parse_pr_url(URL + "?tab=files#diff").url == PR.url
    assert parse_pr_url(URL.replace("github.com", "GITHUB.COM:443")).url == PR.url
    for data, state, draft in [
        (record(), "open", False), (record(draft=True), "open", True),
        (record(state="closed"), "closed", False),
        (record(state="closed", merged=True), "merged", False),
        (record(state="closed", merged_at="2026-10-15T01:00:00Z"), "merged", False),
    ]:
        value = summary(PR, data)
        assert (value["state"], value["draft"], value["accessible"]) == (state, draft, True)
    assert summary(PR, error="unavailable")["state"] == "unknown"


@pytest.mark.parametrize("userinfo", ["user", "user:password", ":password", "user:", ":", ""])
def test_outgoing_links_reject_any_userinfo_even_empty_username(userinfo):
    assert web_link(f"https://{userinfo}@github.com/org/repo/pull/1") is None
    assert web_link("https://github.com/org/repo/pull/1") == "https://github.com/org/repo/pull/1"
    assert web_link("https://github.com/org/repo/pull/1#discussion@123") is not None

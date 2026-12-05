from contextlib import asynccontextmanager

import httpx

from moyai.api import COOKIE, create_app
from moyai.models import User, new_id


@asynccontextmanager
async def member_client(runtime):
    async with runtime.database.sessions.begin() as db:
        user = User(id=new_id(), username=new_id(), display_name="Teammate", password="unused")
        db.add(user)
    token, csrf = runtime.security.issue_session(user.id, user.auth_version)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(runtime, run_dispatcher=False)),
        base_url="http://testserver", cookies={COOKIE: token}, headers={"X-Moyai-CSRF": csrf},
    ) as client:
        yield client, user

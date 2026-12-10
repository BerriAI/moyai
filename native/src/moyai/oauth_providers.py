"""Personal grants use the deployment's canonical OAuth apps and provider helpers."""

from __future__ import annotations

import base64
import hashlib
import math
from typing import TYPE_CHECKING, Literal

from app.connector_errors import ConnectorError
from app.db import database as source_database

if TYPE_CHECKING:
    from .product_connections import ProductConnections

# Slack keeps its existing PersonalSlack service, storage, callback and tools.
OAuthProvider = Literal["github", "gitlab", "google_calendar", "gmail"]
PROVIDERS: dict[OAuthProvider, str] = {
    "github": "GitHub", "gitlab": "GitLab", "google_calendar": "Google Calendar", "gmail": "Gmail",
}


async def client_identity(service: ProductConnections, provider: OAuthProvider) -> str:
    def read():
        identity, secret = service.connectors.oauth_client(provider, personal=True)
        if not identity or not secret:
            return ""
        if provider == "github" and service.settings.github_user_app_selected:
            return f"github-app:{identity}"
        if provider == "gitlab":
            # A sign-in belongs to the GitLab it was made on, so its token is never sent to another one.
            return f"{identity}@{service.settings.gitlab_oauth_base_url}"
        return identity
    return await source_database(read)


async def authorization_url(
    service: ProductConnections, provider: OAuthProvider, state: str, verifier: str, *, calendar_event_writes: bool = False,
) -> str:
    if provider in ("gmail", "google_calendar"):
        from app.google_apps import authorization_url as google_authorization_url
        return await source_database(google_authorization_url, service.connectors, provider, state, verifier, calendar_event_writes=calendar_event_writes)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    return await source_database(
        service.connectors.authorization_url, provider, state, code_challenge=challenge, personal=True,
    )


async def exchange(
    service: ProductConnections, provider: OAuthProvider, identity: str, *,
    code: str = "", verifier: str = "", previous: dict | None = None, calendar_event_writes: bool = False,
) -> dict:
    """Reuse canonical exchange/verification without reading an organization token."""
    if not identity or await client_identity(service, provider) != identity:
        raise ConnectorError("The app configuration changed. Connect your account again.", dispatched=False)
    if previous is not None and not previous.get("refresh_token"):
        raise ConnectorError("This connection expired. Connect your account again.", dispatched=False)

    calendar_event_writes = previous.get("calendar_event_writes") is True if previous is not None else calendar_event_writes

    async def redeem(connectors):
        value = await connectors.exchange(
            provider, code=code or None, code_verifier=verifier or None,
            refresh_token=previous["refresh_token"] if previous else None,
            personal=True, **({"calendar_event_writes": True} if calendar_event_writes else {}),
        )
        if (
            not isinstance(value.get("access_token"), str) or not value["access_token"].strip()
            or ("refresh_token" in value and not isinstance(value["refresh_token"], str))
            or ("expires_at" in value and (
                type(value["expires_at"]) not in (int, float)
                or not math.isfinite(value["expires_at"]) or value["expires_at"] <= 0
            ))
        ):
            raise ConnectorError("The provider returned invalid account credentials.", dispatched=False)
        if previous and not value.get("refresh_token"):
            value["refresh_token"] = previous["refresh_token"]
        if previous and provider in {"gmail", "google_calendar"} and value.get("subject") != previous.get("subject"):
            raise ConnectorError("The Google account changed. Connect it again.", dispatched=False)
        if calendar_event_writes:
            from app.google_apps import CALENDAR_EVENTS_SCOPE
            if provider != "google_calendar" or CALENDAR_EVENTS_SCOPE not in value.get("scope", "").split():
                raise ConnectorError("Google did not grant event editing access.", dispatched=False)
            value["calendar_event_writes"] = True
        # GitLab has replaced the refresh token by now, so a renewal does not ask it anything more that could fail.
        label = previous["label"] if previous and provider == "gitlab" else await connectors.verify(provider, value)
        return {**value, "client_id": identity, "label": label}

    value = await service.execution.call(redeem)
    if await client_identity(service, provider) != identity:
        raise ConnectorError("The app configuration changed. Connect your account again.", dispatched=False)
    return value

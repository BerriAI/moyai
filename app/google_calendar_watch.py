"""Host-only Calendar notification channels; the caller owns durable lifecycle.

Persist the channel ID/token verifier before watch: Google's initial sync callback
can precede its response. Renewal creates a new ID and may overlap the old channel.
Callbacks only prompt reconciliation; they neither advance sync cursors nor prove
the account is unchanged. No channel token or OAuth credential belongs in logs.

https://developers.google.com/workspace/calendar/api/guides/push
https://developers.google.com/workspace/calendar/api/v3/reference/events/watch
https://developers.google.com/workspace/calendar/api/v3/reference/channels/stop
"""
from __future__ import annotations

import asyncio
import hmac
import re
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from http.client import HTTPException
from typing import Annotated, Protocol, cast
from urllib.parse import urlsplit
from uuid import UUID

import httplib2
from google.auth.exceptions import GoogleAuthError
from googleapiclient.errors import Error as GoogleAPIError
from googleapiclient.errors import HttpError
from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    field_validator,
)

from . import google_calendar_tools as calendar
from .connector_errors import ConnectorError

# An application bound, not a claim about Google's maximum channel lifetime.
MAX_LIFETIME = timedelta(days=7)
MAX_RESOURCE_ID = 1024
ChannelID = Annotated[str, Field(min_length=1, max_length=64, strict=True)]
ResourceID = Annotated[str, Field(min_length=1, max_length=MAX_RESOURCE_ID, strict=True)]
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)


def _now() -> datetime:
    return datetime.now(UTC)


def _milliseconds(value: datetime) -> int:
    delta = value - _EPOCH
    return (delta.days * 86400 + delta.seconds) * 1000 + delta.microseconds // 1000


class _Channel(BaseModel):
    model_config = ConfigDict(strict=True, frozen=True, extra="forbid", revalidate_instances="always")

    channel_id: ChannelID

    @field_validator("channel_id")
    @classmethod
    def valid_channel_id(cls, value: str) -> str:
        # Deliberately narrower than Google's "UUID or similar unique string".
        # Preserve spelling: the caller persisted this exact ID before dispatch.
        if str(UUID(value)) != value.lower():
            raise ValueError("Use a hyphenated channel UUID.")
        return value


class _Stop(_Channel):
    resource_id: ResourceID = Field(repr=False)

    @field_validator("resource_id")
    @classmethod
    def valid_resource_id(cls, value: str) -> str:
        if not value.isprintable() or any(char.isspace() for char in value):
            raise ValueError("Use an exact nonblank resource ID.")
        return value


class WatchResult(_Stop):
    """Private host metadata. The channel's actual provider expiry is authoritative."""

    expires_at: AwareDatetime


class _Watch(_Channel):
    calendar_id: calendar.OpaqueID = Field(repr=False)
    channel_token: str = Field(min_length=1, max_length=256, repr=False)
    address: str = Field(min_length=1, max_length=2048, repr=False)
    expires_at: AwareDatetime

    @field_validator("channel_token")
    @classmethod
    def header_safe_token(cls, value: str) -> str:
        if not all("!" <= char <= "~" for char in value):
            raise ValueError("Use a visible ASCII channel token.")
        return value

    @field_validator("address")
    @classmethod
    def https_callback(cls, value: str) -> str:
        if not value.isprintable() or any(char.isspace() for char in value):
            raise ValueError("Use an HTTPS callback URL.")
        url = urlsplit(value)
        if (
            url.scheme != "https" or not url.hostname or url.username is not None
            or url.password is not None or url.fragment or "\\" in value
            or url.port == 0
        ):
            raise ValueError("Use an HTTPS callback without userinfo or a fragment.")
        return value

    @field_validator("expires_at")
    @classmethod
    def bounded_expiration(cls, value: datetime) -> datetime:
        value = value.astimezone(UTC).replace(microsecond=value.microsecond // 1000 * 1000)
        if not timedelta() < value - _now() <= MAX_LIFETIME:
            raise ValueError("Channel expiration must be in the next seven days.")
        return value


class Events(Protocol):
    def watch(self, *, calendarId: str, body: dict[str, str]) -> calendar.Request: ...


class Channels(Protocol):
    def stop(self, *, body: dict[str, str]) -> calendar.Request: ...


class Service(Protocol):
    def events(self) -> Events: ...
    def channels(self) -> Channels: ...
    def close(self) -> None: ...


ServiceFactory = Callable[[str], Service]


class _SingleRequestConnection(httplib2.HTTPSConnectionWithTimeout):
    _sent = False

    def request(self, *args, **kwargs):
        # httplib2 retries BadStatusLine even when SDK num_retries=0. Its
        # documented connection_type extension lets us block a second send
        # without changing global retry settings or reimplementing HTTP.
        if self._sent:
            raise OSError("Calendar channel request cannot be replayed.")
        self._sent = True
        return super().request(*args, **kwargs)


class _ChannelHttp(httplib2.Http):
    def request(self, uri, method="GET", body=None, headers=None,
                redirections=0, connection_type=None):
        return super().request(
            uri, method=method, body=body, headers=headers, redirections=0,
            connection_type=_SingleRequestConnection,
        )


def _http() -> httplib2.Http:
    return _ChannelHttp(timeout=calendar.TIMEOUT_SECONDS)


def _service(access_token: str) -> Service:
    # Official static-discovery SDK, timeout-bounded private transport, token-only
    # auth without refresh or redirects. No new scopes or model-facing tools.
    return cast(Service, calendar._service(access_token, http_factory=_http))


def _invalid_response() -> ConnectorError:
    # The channel may already exist, even if its response cannot be used.
    return ConnectorError("Google Calendar returned an invalid channel response.",
                          code="invalid_response", dispatched=True)


def _watch_result(value: object, args: _Watch) -> WatchResult:
    data = calendar._object(value)
    if data.get("kind") != "api#channel" or data.get("id") != args.channel_id:
        raise _invalid_response()
    if "token" in data:
        token = data["token"]
        if not isinstance(token, str) or not hmac.compare_digest(token.encode(), args.channel_token.encode()):
            raise _invalid_response()
    expiration = data.get("expiration")
    if isinstance(expiration, str) and re.fullmatch(r"[0-9]{1,15}", expiration):
        expiration = int(expiration)
    if type(expiration) is not int or not _milliseconds(_now()) < expiration <= _milliseconds(args.expires_at):
        raise _invalid_response()
    try:
        return WatchResult.model_validate({
            "channel_id": args.channel_id, "resource_id": data.get("resourceId"),
            "expires_at": _EPOCH + timedelta(milliseconds=expiration),
        })
    except (ValidationError, OverflowError):
        raise _invalid_response() from None


def _http_error(exc: HttpError, *, creating: bool) -> ConnectorError:
    mapped = calendar._http_error(exc)
    status = cast(calendar.ErrorResponse, exc.resp).status
    # An explicit client rejection is safe to classify. Timeouts/server failures
    # can follow a successful creation, so never advertise them as safe to replay.
    rejected = 400 <= status < 500 and status != 408
    return ConnectorError(
        "Google Calendar channel request failed.", code=mapped.code,
        dispatched=True, rejected=rejected,
        retryable=mapped.retryable and (rejected or not creating),
        status_code=status, retry_after=mapped.retry_after,
    )


def _call(access_token: str, args: _Watch | _Stop, service_factory: ServiceFactory) -> WatchResult | None:
    creating = isinstance(args, _Watch)
    dispatched = False
    try:
        service = service_factory(access_token)
        try:
            if isinstance(args, _Watch):
                request = service.events().watch(
                    calendarId=args.calendar_id,
                    body={
                        "id": args.channel_id, "token": args.channel_token, "type": "web_hook",
                        "address": args.address, "expiration": str(_milliseconds(args.expires_at)),
                    },
                )
            else:
                request = service.channels().stop(body={"id": args.channel_id, "resourceId": args.resource_id})
            dispatched = True
            # These POSTs manage remote resources. In particular, a lost watch
            # response must not cause automatic duplicate channel creation.
            response = request.execute(num_retries=0)
            return _watch_result(response, args) if isinstance(args, _Watch) else None
        finally:
            service.close()
    except ConnectorError:
        raise
    except HttpError as exc:
        if not creating and cast(calendar.ErrorResponse, exc.resp).status in {404, 410}:
            return None
        raise _http_error(exc, creating=creating) from None
    except GoogleAuthError:
        raise ConnectorError("Google Calendar authorization failed; reconnect the account.",
                             code="unauthorized", dispatched=dispatched) from None
    except (OSError, httplib2.HttpLib2Error):
        raise ConnectorError("Google Calendar could not be reached.", code="transport_error",
                             dispatched=dispatched, retryable=not creating or not dispatched) from None
    except (GoogleAPIError, ValueError, TypeError, KeyError, HTTPException):
        raise ConnectorError("Google Calendar channel request failed.", code="provider_error",
                             dispatched=dispatched) from None


def _access_token(value: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ConnectorError("Connect Google Calendar before managing notifications.",
                             code="unauthorized", dispatched=False)
    return value


async def watch(
    access_token: str, *, calendar_id: str, channel_id: str, channel_token: str,
    address: str, expires_at: datetime, service_factory: ServiceFactory = _service,
) -> WatchResult:
    """Create one per-calendar channel, with no automatic retries.

    The caller must first commit its channel ID, token verifier and account/client
    binding, because the initial sync callback may beat this response. Use a fresh
    UUID/token for renewal; preserve the old channel until replacement is durable.
    Existing calendar.events.readonly authorization suffices.

    Expiry must be timezone-aware, future, and at most seven days away (our bound).
    Google may shorten it. Missing, expired or later-than-requested response expiry
    fails closed as an uncertain creation; the API's optional expiry is not guessed.
    Transport/server errors after dispatch are also uncertain: retain pending state
    for callback/reconciliation and cleanup rather than blindly replaying creation.
    """
    try:
        args = _Watch(
            calendar_id=calendar_id, channel_id=channel_id, channel_token=channel_token,
            address=address, expires_at=expires_at,
        )
    except (ValidationError, OverflowError):
        raise ConnectorError("Invalid Google Calendar channel arguments.",
                             code="invalid_arguments", dispatched=False) from None
    return cast(WatchResult, await asyncio.to_thread(_call, _access_token(access_token), args, service_factory))


async def stop(
    access_token: str, *, channel_id: str, resource_id: str, service_factory: ServiceFactory = _service,
) -> None:
    """Stop one exact channel; 404/410 mean it is already absent.

    The host supplies authorization for the same user and OAuth client that
    created the channel. This call does not alter parent state, renew, or retry.
    """
    try:
        args = _Stop(channel_id=channel_id, resource_id=resource_id)
    except ValidationError:
        raise ConnectorError("Invalid Google Calendar channel arguments.",
                             code="invalid_arguments", dispatched=False) from None
    await asyncio.to_thread(_call, _access_token(access_token), args, service_factory)

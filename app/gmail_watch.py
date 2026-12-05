"""Host-only mailbox identity and watch registration; lifecycle is caller-owned.

https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile
https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/watch
https://developers.google.com/workspace/gmail/api/guides/push

The caller binds account identity and persists pending registration before watch:
a successful request immediately emits a notification. Neither returned history
ID establishes a processed baseline. Renewal, callback authentication and cursor
promotion belong to the host. There is deliberately no mailbox-wide stop here.
"""
from __future__ import annotations

import asyncio
import json
import re
import ssl
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Annotated, Protocol, cast

import google_auth_httplib2
import httplib2
from google.auth.exceptions import GoogleAuthError
from google.oauth2.credentials import Credentials
from googleapiclient.errors import HttpError
from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    EmailStr,
    Field,
    TypeAdapter,
    ValidationError,
    field_validator,
)

from . import gmail_tools as gmail
from .connector_errors import ConnectorError
from .google_calendar_watch import _ChannelHttp

# Response sanity bound: seven days plus five minutes of provider clock skew.
# The caller should renew daily, and must not infer a lease from this constant.
MAX_LIFETIME = timedelta(days=7, minutes=5)
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
TopicName = Annotated[str, Field(
    strict=True, max_length=302,
    pattern=r"^projects/[a-z][a-z0-9-]{4,28}[a-z0-9]/topics/[A-Za-z][A-Za-z0-9_.~+%\-]{2,254}$",
)]
_TOPIC = TypeAdapter(TopicName)


class _Result(BaseModel):
    model_config = ConfigDict(
        strict=True, frozen=True, extra="forbid", revalidate_instances="always", hide_input_in_errors=True,
    )

    history_id: gmail.HistoryId = Field(repr=False)


class ProfileResult(_Result):
    email_address: EmailStr = Field(max_length=254, repr=False)

    @field_validator("email_address", mode="before")
    @classmethod
    def exact_email(cls, value: object) -> object:
        if (
            not isinstance(value, str) or not value.isprintable()
            or any(char.isspace() for char in value) or "<" in value or ">" in value
        ):
            raise ValueError("A mailbox email address is required.")
        return value


class WatchResult(_Result):
    """Provider expiration in UTC; history_id is a candidate, never a baseline."""

    expires_at: AwareDatetime


class Users(Protocol):
    def getProfile(self, *, userId: str, fields: str) -> gmail.Request: ...
    def watch(self, *, userId: str, body: dict[str, str], fields: str) -> gmail.Request: ...


class Service(Protocol):
    def users(self) -> Users: ...
    def close(self) -> None: ...


ServiceFactory = Callable[[str], Service]
HttpFactory = Callable[[], httplib2.Http]


class _AuthorizedHttp(google_auth_httplib2.AuthorizedHttp):
    def request(self, *args, **kwargs):
        # The SDK logs raw malformed 403 bodies, reason/message fields and
        # retried transport exceptions. Scrub before its retry machinery sees
        # them, without a global logger filter or changing retry classification.
        try:
            response, content = super().request(*args, **kwargs)
        except ssl.SSLError:
            raise ssl.SSLError("Gmail TLS connection failed.") from None
        except TimeoutError:
            raise TimeoutError("Gmail request timed out.") from None
        except ConnectionError:
            raise ConnectionError("Gmail connection failed.") from None
        except OSError as exc:
            raise OSError(exc.errno, "Gmail transport failed.") from None
        except httplib2.ServerNotFoundError:
            raise httplib2.ServerNotFoundError("Gmail server could not be reached.") from None
        if response.status >= 400:
            reason = "forbidden"
            if response.status == 403 and len(content) <= 16384:
                try:
                    data = json.loads(content)
                    raw = data["error"]["errors"][0]["reason"]
                    if raw in {"rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded"}:
                        reason = raw
                except (ValueError, TypeError, KeyError, IndexError):
                    pass
            content = json.dumps({
                "error": {"message": "Gmail request failed.", "errors": [{"reason": reason}]},
            }).encode()
        return response, content


def _service(
    access_token: str, *, watching: bool = False, http_factory: HttpFactory | None = None,
) -> Service:
    # Gmail's existing factory does not accept a transport override. Reuse its
    # builder, scope and timeout, and Calendar's guarded httplib2 transport.
    # A private transport per invocation also keeps concurrent workers isolated.
    http = http_factory() if http_factory else (
        _ChannelHttp(timeout=gmail.HTTP_TIMEOUT_SECONDS) if watching
        else httplib2.Http(timeout=gmail.HTTP_TIMEOUT_SECONDS)
    )
    http.follow_redirects = False
    try:
        authorized = _AuthorizedHttp(
            Credentials(token=access_token, scopes=[gmail.SCOPE]), http=http,
            refresh_status_codes=(), max_refresh_attempts=0,
        )
        return cast(Service, gmail.build(
            "gmail", "v1", http=authorized, static_discovery=True, cache_discovery=False, num_retries=0,
        ))
    except Exception:
        http.close()
        raise


def _watch_service(access_token: str) -> Service:
    return _service(access_token, watching=True)


def _now() -> datetime:
    return datetime.now(UTC)


def _milliseconds(value: datetime) -> int:
    delta = value - _EPOCH
    return (delta.days * 86400 + delta.seconds) * 1000 + delta.microseconds // 1000


def _invalid_response() -> ConnectorError:
    return ConnectorError("Gmail returned an invalid response.", code="invalid_response", dispatched=True)


def _expiration(value: object) -> datetime:
    # Google represents this int64 as a decimal string. Reject floats/booleans,
    # missing values and unbounded numbers before integer/datetime conversion.
    if not isinstance(value, str) or re.fullmatch(r"[0-9]{1,16}", value) is None:
        raise _invalid_response()
    millis = int(value)
    stamp = _now()
    if not _milliseconds(stamp) < millis <= _milliseconds(stamp + MAX_LIFETIME):
        raise _invalid_response()
    return _EPOCH + timedelta(milliseconds=millis)


def _safe_error(error: ConnectorError, *, watching: bool, dispatched: bool) -> ConnectorError:
    status = error.status_code
    rejected = dispatched and isinstance(status, int) and 400 <= status < 500 and status != 408
    return ConnectorError(
        "Gmail watch request failed." if watching else "Gmail profile request failed.",
        code=error.code, dispatched=dispatched, rejected=rejected,
        retryable=error.retryable and (not watching or not dispatched or rejected),
        status_code=status, retry_after=error.retry_after,
    )


def _call(
    access_token: str, topic_name: str | None, service_factory: ServiceFactory,
) -> ProfileResult | WatchResult:
    watching = topic_name is not None
    dispatched = False
    try:
        service = service_factory(access_token)
        try:
            if topic_name is None:
                request = service.users().getProfile(userId="me", fields="emailAddress,historyId")
                dispatched = True
                data = gmail._execute(request)  # Existing bounded read retry policy.
                return ProfileResult.model_validate({
                    "email_address": data.get("emailAddress"), "history_id": data.get("historyId"),
                })
            request = service.users().watch(
                userId="me", body={"topicName": topic_name}, fields="historyId,expiration",
            )
            dispatched = True
            # No label filter: all mailbox changes. An ambiguous POST must not
            # be replayed; _ChannelHttp also blocks httplib2's hidden retry.
            data = gmail._object(request.execute(num_retries=0))
            return WatchResult.model_validate({
                "history_id": data.get("historyId"), "expires_at": _expiration(data.get("expiration")),
            })
        finally:
            service.close()
    except HttpError as exc:
        raise _safe_error(gmail._http_error(exc), watching=watching, dispatched=dispatched) from None
    except ConnectorError as exc:
        raise _safe_error(exc, watching=watching, dispatched=dispatched) from None
    except ValidationError:
        raise _invalid_response() from None
    except GoogleAuthError:
        raise ConnectorError("Reconnect Gmail; its authorization is no longer valid.",
                             code="authentication_required", dispatched=dispatched) from None
    except (OSError, httplib2.HttpLib2Error):
        raise ConnectorError(
            "Gmail could not be reached.", code="provider_unavailable", dispatched=dispatched,
            retryable=not watching or not dispatched,
        ) from None
    except Exception:  # noqa: BLE001 — sanitize the credential-bearing SDK boundary.
        raise ConnectorError("Gmail request failed.", code="provider_error", dispatched=dispatched) from None


def _access_token(value: str) -> str:
    if not isinstance(value, str) or not 1 <= len(value) <= 16384 or not all("!" <= c <= "~" for c in value):
        raise ConnectorError("Connect Gmail before managing notifications.",
                             code="authentication_required", dispatched=False)
    return value


async def profile(access_token: str, *, service_factory: ServiceFactory = _service) -> ProfileResult:
    """Read the authenticated mailbox identity and current history, with SDK retries."""
    return cast(ProfileResult, await asyncio.to_thread(_call, _access_token(access_token), None, service_factory))


async def watch(
    access_token: str, *, topic_name: str, service_factory: ServiceFactory = _watch_service,
) -> WatchResult:
    """Register/renew all mailbox changes once; no retry or automatic stop.

    topic_name must use a standard project ID and Pub/Sub topic ID. The caller
    owns the topic, Gmail publish permission and matching OAuth project setup;
    this helper does not provision or inspect cloud resources. A notification
    can precede durable handling of this response. Malformed responses and
    transport/server failures after dispatch leave creation uncertain.
    """
    try:
        topic = _TOPIC.validate_python(topic_name)
        if topic.rsplit("/", 1)[-1].startswith("goog"):
            raise ValueError("Reserved topic prefix.")
    except (ValidationError, ValueError):
        raise ConnectorError("Invalid Gmail watch arguments.", code="invalid_arguments", dispatched=False) from None
    return cast(WatchResult, await asyncio.to_thread(_call, _access_token(access_token), topic, service_factory))

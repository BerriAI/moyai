"""Host-only Gmail history and recent-message reads; persistence belongs to the caller."""
from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Literal, Protocol, cast

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from typing_extensions import TypedDict

from . import gmail_tools as gmail
from .connector_errors import ConnectorError

MAX_PAGES = 10
MAX_PAGE_SIZE = 500
HISTORY_FIELDS = "history(id),historyId,nextPageToken"
RecentScope = Literal["gmail_recent_10_v1"]
RECENT_SCOPE: RecentScope = "gmail_recent_10_v1"


class History(Protocol):
    def list(self, *, userId: str, startHistoryId: str, maxResults: int,
             pageToken: str | None, fields: str) -> gmail.Request: ...


class Users(Protocol):
    def getProfile(self, *, userId: str, fields: str) -> gmail.Request: ...
    def history(self) -> History: ...


class Service(Protocol):
    def users(self) -> Users: ...
    def close(self) -> None: ...


ServiceFactory = Callable[[str], Service]


class GmailCursor(BaseModel):
    """Account-bound host state, never a model argument or an OAuth credential.

    Set coverage_complete only after the host durably reconciles its entire
    intended scan scope. Partial reads, failed processing, and a changed scope
    must not authorize the unchanged gate.
    """

    model_config = ConfigDict(
        strict=True, extra="forbid", frozen=True, revalidate_instances="always",
    )
    history_id: gmail.HistoryId
    coverage_complete: bool = False


class _ProbeArgs(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    cursor: GmailCursor | None = None
    max_pages: int = Field(default=3, ge=1, le=MAX_PAGES)
    page_size: int = Field(default=100, ge=1, le=MAX_PAGE_SIZE)


Reason = Literal[
    "missing_cursor", "incomplete_baseline", "stale_history",
    "page_limit", "page_token_cycle", "history_changed", "no_changes",
]


class Coverage(TypedDict):
    baseline_complete: bool
    history_complete: bool
    pages_read: int
    records_seen: int
    has_more: bool | None


class ProbeResult(TypedDict):
    status: Literal["unchanged", "changed", "full_sync_required", "incomplete"]
    reason: Reason
    start_history_id: str | None
    # Candidate only: commit after successful host processing, never on partial work.
    checkpoint_history_id: str | None
    # Capture BEFORE a full scan; replay history from here once that scan completes.
    scan_start_history_id: str | None
    coverage: Coverage


class RecentResult(TypedDict):
    """Input coverage of the selected recent messages, never the whole mailbox."""

    messages: list[gmail.MessageRecord]
    unread_messages: list[gmail.Unread]
    complete: bool
    older_messages_available: bool
    scope: RecentScope


def _read_recent(access_token: str, service_factory: gmail.ServiceFactory) -> RecentResult:
    service = service_factory(access_token)
    try:
        data = gmail._execute(service.users().messages().list(
            userId="me", q="", maxResults=10, pageToken=None, includeSpamTrash=False,
            fields="messages(id,threadId),nextPageToken,resultSizeEstimate",
        ))
        references = data.get("messages", [])
        cursor = data.get("nextPageToken", "")
        estimate = data.get("resultSizeEstimate")
        if (
            not gmail._is_list(references) or len(references) > 10
            or not isinstance(cursor, str) or len(cursor) > 4096
            or (cursor and not cursor.strip())
            or (estimate is not None and (type(estimate) is not int or estimate < 0))
        ):
            raise gmail._invalid_response()
        identities = set[str]()
        for raw_reference in references:
            reference = gmail._object(raw_reference)
            identity = gmail._identity(reference.get("id"))
            gmail._identity(reference.get("threadId"))
            if identity in identities:
                raise gmail._invalid_response()
            identities.add(identity)
        messages, unread = gmail._messages(service, references, max_chars=2000)
        return {
            "messages": messages, "unread_messages": unread,
            "complete": not unread and len(messages) == len(references) and all(
                message["content_complete"] and not message["snippet_truncated"]
                and all(len(value) <= 2000 for value in message.values() if isinstance(value, str))
                for message in messages
            ),
            # Never follow a continuation: older messages are outside this
            # fixed scope, regardless of the estimated mailbox size.
            "older_messages_available": bool(cursor), "scope": RECENT_SCOPE,
        }
    finally:
        service.close()


async def read_recent(
    access_token: str, *, service_factory: gmail.ServiceFactory = gmail._service,
) -> RecentResult:
    """Read at most ten newest non-spam/non-trash messages, with 2,000-char bodies.

    Complete means every selected message was fetched without content omissions
    or scalar evidence exceeding discovery's 2,000-character cap. A continuation
    only reports older mail outside this purpose; it does not make the selected
    input incomplete. This is neither a whole-mailbox scan nor an atomic snapshot.

    Capture a history checkpoint with probe BEFORE this scan. The caller owns
    authorization, downstream processing and cursor promotion; this helper never
    obtains credentials, reads a post-scan checkpoint or persists state.
    """
    try:
        token = gmail._TOKEN.validate_python(access_token)
    except ValidationError:
        raise ConnectorError(
            "Connect Gmail before reading mail.", code="authentication_required", dispatched=False,
        ) from None
    try:
        return await asyncio.to_thread(_read_recent, token, service_factory)
    except ConnectorError:
        raise
    except Exception:  # noqa: BLE001 — sanitize the credential-bearing SDK boundary.
        raise ConnectorError("Gmail could not complete the recent-message read.", code="provider_error") from None


def _service(access_token: str) -> Service:
    # Reuse the provider's token-only, private, timeout-bounded SDK transport.
    # Its narrow tools protocol omits the generated profile/history resources.
    return cast(Service, gmail._service(access_token))


def _full_sync(service: Service, result: ProbeResult, reason: Reason) -> ProbeResult:
    profile = gmail._execute(service.users().getProfile(userId="me", fields="historyId"))
    result["status"] = "full_sync_required"
    result["reason"] = reason
    result["scan_start_history_id"] = gmail._identity(profile.get("historyId"), history=True)
    return result


def _probe(service: Service, args: _ProbeArgs) -> ProbeResult:
    cursor = args.cursor
    result: ProbeResult = {
        "status": "incomplete", "reason": "page_limit",
        "start_history_id": cursor.history_id if cursor else None,
        "checkpoint_history_id": None, "scan_start_history_id": None,
        "coverage": {
            "baseline_complete": bool(cursor and cursor.coverage_complete),
            "history_complete": False, "pages_read": 0, "records_seen": 0,
            "has_more": None,
        },
    }
    if cursor is None or not cursor.coverage_complete:
        return _full_sync(
            service, result, "missing_cursor" if cursor is None else "incomplete_baseline",
        )

    page_token: str | None = None
    seen_tokens: set[str] = set()
    last_record = int(cursor.history_id)
    last_checkpoint = last_record
    for _ in range(args.max_pages):
        try:
            data = gmail._execute(service.users().history().list(
                userId="me", startHistoryId=cursor.history_id,
                maxResults=args.page_size, pageToken=page_token, fields=HISTORY_FIELDS,
            ))
        except ConnectorError as exc:
            if exc.code != "not_found" or exc.status_code != 404:
                raise
            # A 404 on ANY history page invalidates the whole interval. No
            # intermediate page's historyId may be committed.
            result["coverage"]["has_more"] = None
            return _full_sync(service, result, "stale_history")
        result["coverage"]["pages_read"] += 1
        checkpoint = gmail._identity(data.get("historyId"), history=True)
        records = data.get("history", [])
        next_token = data.get("nextPageToken", "")
        if (not gmail._is_list(records) or len(records) > args.page_size
                or not isinstance(next_token, str) or len(next_token) > 4096
                or int(checkpoint) < last_checkpoint):
            raise gmail._invalid_response()
        for record in records:
            revision = int(gmail._identity(gmail._object(record).get("id"), history=True))
            if revision <= last_record or revision > int(checkpoint):
                raise gmail._invalid_response()
            last_record = revision
        result["coverage"]["records_seen"] += len(records)
        result["coverage"]["has_more"] = bool(next_token)
        last_checkpoint = int(checkpoint)
        if not next_token:
            # A revision advance without visible records is conservatively a
            # change as well. Never infer unchanged from an empty final page alone.
            changed = bool(result["coverage"]["records_seen"]) or last_checkpoint != int(cursor.history_id)
            result["status"] = "changed" if changed else "unchanged"
            result["reason"] = "history_changed" if changed else "no_changes"
            result["checkpoint_history_id"] = checkpoint
            result["coverage"]["history_complete"] = True
            return result
        if next_token in seen_tokens:
            result["reason"] = "page_token_cycle"
            return result
        seen_tokens.add(next_token)
        page_token = next_token
    # No external continuation: the host can retry from the unchanged cursor
    # with a larger bounded budget, or begin a full reconciliation.
    return result


def _call(args: _ProbeArgs, access_token: str, service_factory: ServiceFactory) -> ProbeResult:
    service = service_factory(access_token)
    try:
        return _probe(service, args)
    finally:
        service.close()


async def probe(access_token: str, *, cursor: GmailCursor | None = None,
                max_pages: int = 3, page_size: int = 100,
                service_factory: ServiceFactory = _service) -> ProbeResult:
    """Check unfiltered mailbox history without message content or model work.

    Only ``status == "unchanged"`` permits skipping discovery. Bind the cursor
    to the selected account, connection authority and scan scope in the host.
    Never advance it on incomplete scans or failed downstream processing.

    ``full_sync_required`` supplies a pre-scan checkpoint, not a committed
    cursor. After a successful full scan, persist THAT checkpoint with complete
    coverage and replay history from it to catch concurrent mail changes.
    Start every new full scan with ``cursor=None`` unless this result already
    supplied its pre-scan checkpoint; never replace it with a post-scan profile.

    This call consumes at most max_pages history reads plus one profile read
    for an expired cursor. Reuse existing SDK retries; there is no retry loop,
    scheduler, message hydration, mailbox write, or persistence here.
    """
    try:
        args = _ProbeArgs(cursor=cursor, max_pages=max_pages, page_size=page_size)
    except ValidationError:
        raise ConnectorError("Invalid Gmail sync arguments.", code="invalid_arguments", dispatched=False) from None
    try:
        token = gmail._TOKEN.validate_python(access_token)
    except ValidationError:
        raise ConnectorError(
            "Connect Gmail before checking for changes.", code="authentication_required", dispatched=False,
        ) from None
    try:
        return await asyncio.to_thread(_call, args, token, service_factory)
    except ConnectorError:
        raise
    except Exception:  # noqa: BLE001 — sanitize the credential-bearing SDK boundary.
        raise ConnectorError("Gmail could not check for changes.", code="provider_error") from None

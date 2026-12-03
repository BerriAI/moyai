from __future__ import annotations

import math
import time
from collections.abc import Mapping
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from typing import Any, Literal, NotRequired, TypedDict

ConnectorPhase = Literal["startup", "listing", "reconstruction", "dispatch"]
ConnectorOrigin = Literal["provider", "authority", "policy", "unknown"]


def retry_after_seconds(value: str | None) -> float | None:
    """Parse Retry-After without retaining a provider's raw headers."""
    if not value:
        return None
    try:
        delay = float(value)
        if delay < 0:
            return None
    except ValueError:
        try:
            date = parsedate_to_datetime(value)
            if date.tzinfo is None:
                return None
            delay = (date - datetime.now(UTC)).total_seconds()
        except (ValueError, TypeError, OverflowError):
            return None
    return max(0.0, delay) if math.isfinite(delay) else None


def http_failure_policy(
    status: int, headers: Mapping[str, str], *, github: bool = False,
) -> tuple[str, bool, float | None]:
    """Normalize HTTP policy, including GitHub's documented rate-limit 403."""
    delay = retry_after_seconds(headers.get("retry-after"))
    limited = status == 429 or (
        github and status == 403 and (delay is not None or headers.get("x-ratelimit-remaining") == "0")
    )
    if github and limited and headers.get("x-ratelimit-remaining") == "0":
        try:
            reset = float(headers["x-ratelimit-reset"])
        except (KeyError, ValueError):
            pass
        else:
            if math.isfinite(reset):
                delay = max(delay or 0.0, reset - time.time(), 0.0)
    code = "rate_limited" if limited else {
        401: "reconnect_required", 403: "access_denied",
    }.get(status, "provider_http_error")
    return code, limited or status >= 500, delay


class ConnectorProgress(TypedDict):
    """Acknowledged portions of an incomplete operation, kept in its receipt."""

    acknowledged_parts: list[dict[str, Any]]
    completed_units: int
    unit: Literal["characters", "formatted_characters"]


class ConnectorReceipt(TypedDict):
    error: str
    code: str
    dispatched: bool | None
    outcome: Literal["unknown", "partial", "rejected", "failed"]
    outcome_uncertain: bool
    retryable: bool
    status_code: int | None
    retry_after_seconds: float | None
    instruction: str
    source_id: NotRequired[str]
    phase: NotRequired[ConnectorPhase]
    observed_at: NotRequired[str]
    origin: NotRequired[ConnectorOrigin]
    progress: NotRequired[ConnectorProgress]


class ConnectorError(Exception):
    """Safe connector failure metadata; provenance is classified where raised.

    Legacy callers include local authority and validation failures. An untyped
    error is deliberately not evidence of an optional provider outage.
    """

    def __init__(
        self, message: str, *, code: str = 'provider_error', dispatched: bool | None = None,
        retryable: bool = False, status_code: int | None = None, retry_after: float | None = None,
        rejected: bool = False, origin: ConnectorOrigin = "unknown",
        progress: ConnectorProgress | None = None,
    ):
        super().__init__(message)
        self.code, self.dispatched = code, dispatched
        self.retryable, self.status_code, self.retry_after = retryable, status_code, retry_after
        self.rejected = rejected
        self.origin: ConnectorOrigin = origin
        self.progress = progress

    def detached(self) -> ConnectorError:
        """Keep classified metadata without retaining an unsafe provider traceback."""
        return self.contextual(str(self))

    def contextual(self, message: str, *, not_dispatched: bool = False) -> ConnectorError:
        """Add safe host context without erasing the provider's classification."""
        return ConnectorError(
            message, code=self.code, dispatched=False if not_dispatched else self.dispatched,
            retryable=self.retryable,
            status_code=self.status_code, retry_after=self.retry_after, rejected=self.rejected,
            origin=self.origin, progress=self.progress,
        )

    def receipt(
        self, *, write: bool = False, source_id: str | None = None,
        phase: ConnectorPhase | None = None, observed_at: str | None = None,
    ) -> ConnectorReceipt:
        partial = bool(self.progress and self.progress["acknowledged_parts"])
        uncertain = bool(write and (partial or (self.dispatched is not False and not self.rejected)))
        receipt: ConnectorReceipt = {
            'error': str(self), 'code': self.code, 'dispatched': self.dispatched,
            'outcome': 'partial' if partial else 'unknown' if uncertain else
                       'rejected' if self.rejected or self.dispatched is False else 'failed',
            'outcome_uncertain': uncertain, 'retryable': bool(self.retryable and not uncertain),
            'status_code': self.status_code, 'retry_after_seconds': self.retry_after,
            'instruction': 'Verify the destination before retrying a write.' if uncertain else
                           'Correct the reported condition before retrying; no uncertain write needs replay.',
        }
        if source_id is not None:
            receipt["source_id"] = source_id
        if phase is not None:
            receipt["phase"] = phase
        if observed_at is not None:
            receipt["observed_at"] = observed_at
        receipt["origin"] = self.origin
        if self.progress is not None:
            receipt["progress"] = self.progress
        return receipt


def connector_evidence(error: BaseException) -> ConnectorError | None:
    """Read host evidence without reclassifying the exception carrying it.

    Authority and cancellation can carry acknowledged multipart progress in
    their cause. They must still propagate as authority and cancellation.
    """
    seen: set[int] = set()
    while id(error) not in seen:
        seen.add(id(error))
        if isinstance(error, ConnectorError):
            return error
        if error.__cause__ is None:
            break
        error = error.__cause__
    return None


def interrupted_progress(progress: ConnectorProgress) -> ConnectorError:
    return ConnectorError(
        "The operation was interrupted after acknowledged parts.",
        code="execution_interrupted", progress=progress,
    )

"""Project native provider records into bounded, same-record evidence fields."""

from __future__ import annotations

import hashlib
import re


def slack_record(record: dict, tool: str, arguments: dict) -> dict:
    if tool not in {"search", "channel", "thread"}:
        return record
    stamp = record.get("ts")
    channel = record.get("channel")
    if isinstance(channel, dict):
        channel = channel.get("id")
    if channel is None and tool in {"channel", "thread"}:
        channel = arguments.get("channel")
    if not (
        isinstance(stamp, str) and re.fullmatch(r"[0-9]+\.[0-9]{6}", stamp)
        and isinstance(channel, str) and re.fullmatch(r"[CDG][A-Z0-9]+", channel)
        and isinstance(record.get("text"), str)
    ):
        return record
    # Search and history omit different optional metadata for the same message.
    # Fingerprint the text actually exposed as evidence, not that representation.
    # Each reply has its own ts and identity; reply-count changes do not create
    # a new revision of the unchanged root message.
    revision = hashlib.sha256(record["text"].encode()).hexdigest()
    result = dict(record)
    # Search supplies permalinks while history/replies need not. Use the same
    # account-scoped channel + message identity in every native read shape.
    for key in ("html_url", "web_url", "permalink", "url", "uid", "uuid"):
        if key in result:
            result[f"provider_{key}"] = result.pop(key)
    result["id"] = f"slack:{channel}:{stamp}"
    result["revision"] = f"observed:{revision}"
    return result


def native_record(provider: str | None, tool: str, arguments: dict, record: dict) -> dict:
    if provider == "slack":
        return slack_record(record, tool, arguments)
    return record

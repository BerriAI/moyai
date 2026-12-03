"""Slack thread presentation; no model calls, credentials, or external writes."""

from __future__ import annotations

import json
import re
from html import unescape
from typing import Any
from urllib.parse import parse_qs

from fastapi import HTTPException

from .links import PR_MENTION
from .pull_requests import parse_pr_url

VIOLET = "#5B3FD1"
NAVIGATION_ACTIONS = {
    "moyai_open_session", "moyai_view_pr", "moyai_review_pr", "moyai_review_bot_access", "moyai_review_bot_secret",
}
PR_REFERENCE_LABEL = re.compile(
    r"(?:reference(?:\s+(?:PR|MR|pull request|merge request))?|PR|MR|pull request|merge request)"
    r"(?:\s*(?:\(not created or reviewed(?: here)?\)|[—–-]\s*not created or reviewed(?: here)?))?\s*:",
    re.IGNORECASE,
)
PR_TEXT_LINK = re.compile(r"<(https://[^\s<>|]+)(?:\|[^>\n]*)?>|(https://[^\s<>]+)")


def plain_slack_title(text: str) -> str:
    """Slack's wire link notation is not a readable conversation title."""
    return re.sub(r"<(https?://[^<>|\s]+)(?:\|([^<>\n]*))?>", lambda match: unescape(match[2] or match[1]), text)


def web_url(public_url: str, route: str) -> str:
    return public_url.rstrip("/") + "/#" + route if public_url else ""


def session_url(public_url: str, session_id: str, source_run_id: str = "") -> str:
    route = "run=" + source_run_id if re.fullmatch(r"[0-9a-f]{32}", source_run_id) else session_id
    return web_url(public_url, route)


def interaction_payload(raw: bytes) -> dict[str, Any]:
    """Decode Slack's signed form without choosing an installation or action."""
    try:
        values = parse_qs(raw.decode(), strict_parsing=True)
        if len(values["payload"]) != 1:
            raise ValueError()
        payload = json.loads(values["payload"][0])
        if not isinstance(payload, dict):
            raise TypeError()
        return payload
    except (ValueError, TypeError, KeyError, UnicodeDecodeError):
        raise HTTPException(400, "Invalid Slack interaction.") from None


def button(label: str, url: str, action: str, *, primary: bool = False) -> dict[str, Any]:
    # Slack only supports green/red button styles, not custom brand colors.
    # The primary PR action uses green; PR attachments carry our violet.
    return {
        "type": "button", "action_id": action, "text": {"type": "plain_text", "text": label},
        "url": url, **({"style": "primary"} if primary else {}),
    }


def navigation_action(payload: dict[str, Any]) -> bool:
    """URL clicks still need an acknowledgment, but never invoke an agent/action."""
    actions = payload.get("actions")
    return bool(
        payload.get("type") == "block_actions" and isinstance(actions, list) and len(actions) == 1
        and isinstance(actions[0], dict) and actions[0].get("type") == "button"
        and isinstance(actions[0].get("action_id"), str)
        and actions[0].get("action_id") in NAVIGATION_ACTIONS
    )


def personal_access_card(url: str, requester: str) -> dict[str, Any]:
    """Host-authored navigation; no secret names, values or approval payload."""
    return _secret_review_card(
        url, "Review personal access", "moyai_review_bot_access",
        f"<@{requester}> can review this personal access request in Moyai. "
        "Sign in with the account linked to your Slack identity. Never paste a key in this thread.",
        "Personal access requested. Only the original requester can review it in Moyai",
    )


def bot_secret_card(url: str) -> dict[str, Any]:
    return _secret_review_card(
        url, "Review bot key", "moyai_review_bot_secret",
        "Someone with Can configure can review this bot-owned key change in Moyai. "
        "Opening the link does not approve it. Enter values only in the secure form, never in this thread.",
        "Bot key change requested. Sign in as a bot configurer to review it",
    )


def _secret_review_card(url: str, label: str, action: str, message: str, fallback: str) -> dict[str, Any]:
    return {
        "color": VIOLET,
        "fallback": f"{fallback}: {url}",
        "blocks": [
            {"type": "section", "text": {"type": "mrkdwn", "verbatim": True, "text": message}},
            {"type": "actions", "elements": [
                button(label, url, action, primary=True),
            ]},
        ],
    }


def pr_cards(answer: str, url: str) -> list[dict[str, Any]]:
    """Present PRs explicitly linked in the answer, without claiming publication.

    Markdown labels are authored answer text, not fetched GitHub metadata. Plain
    links get a factual repository/number heading. Code examples are excluded.
    """
    prose = re.sub(r"```.*?(?:```|\Z)|`[^`\n]*`", "", answer, flags=re.DOTALL)
    labels = {
        match[2]: match[1]
        for match in re.finditer(r"\[([^\]\n]{1,200})\]\((https://[^\s<>)]{1,2048})\)", prose)
    }
    cards, seen = [], set()
    for match in PR_MENTION.finditer(prose):
        if match.start() and prose[match.start() - 1] not in " \t\r\n([<\"':":
            continue
        suffix = prose[match.end():match.end() + 1]
        if suffix and suffix not in " \t\r\n?/#)>]}.,;:!\"'|":
            continue
        try:
            pr = parse_pr_url(match[0])
        except HTTPException:
            continue
        if pr.url in seen:
            continue
        seen.add(pr.url)
        title = labels.get(match[0], "")
        # A URL used as its own Markdown label adds no useful title.
        if title.startswith(("https://", "http://")):
            title = ""
        kind, marker = ("MR", "!") if pr.provider == "gitlab" else ("PR", "#")
        heading = f"{kind} {marker}{pr.number}" + (" · " + title if title else "")
        actions = [button("View " + kind, pr.url, "moyai_view_pr", primary=True)]
        if url:
            actions.append(button("Open Moyai session", url, "moyai_open_session"))
        cards.append({
            "color": VIOLET, "fallback": f"{pr.repository} {marker}{pr.number}: {pr.url}",
            "blocks": [
                {"type": "context", "elements": [
                    {"type": "plain_text", "text": "🚅 LiteLLM · Moyai"},
                ]},
                {"type": "section", "text": {"type": "plain_text", "text": heading}},
                {"type": "context", "elements": [
                    {"type": "plain_text", "text": "Repo: " + pr.repository},
                ]},
                {"type": "actions", "elements": actions},
            ],
        })
        if len(cards) == 5:
            break
    return cards


def without_pr_references(text: str, cards: list[dict[str, Any]] | None) -> str:
    """Replace standalone PR-link lines with their cards, not surrounding prose."""
    urls = {
        element["url"] for card in cards or [] for block in card["blocks"]
        if block["type"] == "actions" for element in block["elements"]
        if element.get("action_id") == "moyai_view_pr"
    }
    if not urls:
        return text
    kept, fenced = [], False
    for line in text.splitlines(keepends=True):
        if line.lstrip().startswith("```"):
            fenced = not fenced
        links = list(PR_TEXT_LINK.finditer(line))
        if fenced or "`" in line or len(links) != 1:
            kept.append(line)
            continue
        link = links[0]
        prefix = re.sub(r"^\s*(?:[-+*]|\d+[.)])\s+", "", line[:link.start()]).replace("*", "").strip()
        suffix = line[link.end():].strip().strip(".*")
        try:
            pr = parse_pr_url(unescape((link[1] or link[2]).rstrip(".,;!")))
        except HTTPException:
            kept.append(line)
            continue
        if (
            pr.url not in urls or suffix
            or (prefix and not PR_REFERENCE_LABEL.fullmatch(prefix))
        ):
            kept.append(line)
    return "".join(kept).strip()


def thread_message(
    text: str, url: str, *, cards: list[dict[str, Any]] | None = None,
    controls: list[dict[str, Any]] | None = None, questions: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Keep fallback text accessible and all section text inside Slack's limit."""
    from app.slack_format import split_reply

    # Keep one message even for long answers. Its blocks carry the readable
    # text; the saved conversation remains the source for anything beyond it.
    if len(text) > 32_000:
        text = text[:32_000] + "\n\nOpen the Moyai session for the full answer."
    visible = without_pr_references(text, cards)
    link = f"<{url}|[↗︎]>" if url and not cards else ""
    if link:
        fenced = visible.rstrip().endswith("```") or visible.count("```") % 2 == 1
        suffix = ("\n" if fenced else " ") + link
        parts = split_reply(visible, limit=2900 - len(suffix)) if visible.strip() else []
    else:
        suffix = ""
        parts = split_reply(visible, limit=2900) if visible.strip() or not cards else []
    if link:
        if parts:
            parts[-1] += suffix
        else:
            parts = [link]
    blocks: list[dict[str, Any]] = [
        {"type": "section", "text": {"type": "mrkdwn", "text": part, "verbatim": True}}
        for part in parts
    ]
    blocks.extend(questions or [])
    actions = list(controls or [])
    if actions:
        blocks.append({"type": "actions", "elements": actions})
    fallback = text
    for card in cards or []:
        if card["fallback"].rsplit(": ", 1)[-1].casefold() not in fallback.casefold():
            fallback += "\n\n" + card["fallback"]
    return {
        "text": fallback[:36_000] + ("\n\nOpen session: " + url if url else ""),
        "blocks": blocks, "attachments": cards or [],
    }


def saved_message(content: bytes, destination: dict[str, Any]) -> dict[str, Any]:
    """Old standalone outbox rows remain plain text until they have drained."""
    if destination.get("rich_reply") is True:
        return json.loads(content)
    return {"text": content.decode(), "blocks": [], "attachments": []}

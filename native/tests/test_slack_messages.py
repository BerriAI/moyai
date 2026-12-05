"""Thread payloads through the real durable adapters; transports are test doubles."""


import pytest
from app.slack_format import slack_text
from test_product_slack import bridge as canonical_bridge
from test_product_slack import slack as canonical_slack

from moyai.slack_messages import pr_cards, session_url, thread_message
from moyai.slack_questions import CHOICE_ACTION, SUBMIT_ACTION, SlackQuestions

PR = "https://github.com/BerriAI/moyai/pull/495"
URL = "https://moyai.example/#session"
bridge = canonical_bridge
slack = canonical_slack


def buttons(message):
    blocks = message.get("blocks", []) + [
        block for attachment in message.get("attachments", []) for block in attachment["blocks"]
    ]
    return [element for block in blocks if block["type"] == "actions" for element in block["elements"]]


def test_pr_cards_use_answer_labels_without_claiming_publication():
    cards = pr_cards(f"[Keep native commentary]({PR})\nAgain: {PR}", URL)
    assert len(cards) == 1 and cards[0]["color"] == "#5B3FD1"
    assert cards[0]["blocks"][1]["text"] == {
        "type": "plain_text", "text": "PR #495 · Keep native commentary",
    }
    actions = buttons({"attachments": cards})
    assert [item["text"]["text"] for item in actions] == ["View PR", "Open Moyai session"]
    assert actions[0]["style"] == "primary" and actions[0]["url"] == PR.lower()
    assert "style" not in actions[1] and actions[1]["url"] == URL


@pytest.mark.parametrize("answer", [
    f"`{PR}`", f"```example\n{PR}\n```", f"```{PR}", PR + "oops",
    PR.replace("github.com", "github.com.evil"), "prefix" + PR,
    "https://example.com/" + PR, "https://github.com/../moyai/pull/495",
])
def test_examples_and_invalid_pr_urls_do_not_create_cards(answer):
    assert pr_cards(answer, URL) == []


def test_card_limit_and_plain_links():
    cards = pr_cards("\n".join(f"https://github.com/owner/repo/pull/{n}" for n in range(1, 9)), "")
    assert len(cards) == 5
    assert cards[0]["blocks"][1]["text"]["text"] == "PR #1"
    assert [item["action_id"] for item in buttons({"attachments": cards})] == ["moyai_view_pr"] * 5


def test_session_route_and_long_fenced_answer():
    assert session_url("https://moyai.example/", "native", "a" * 32).endswith("/#run=" + "a" * 32)
    assert session_url("https://moyai.example", "native", "invalid").endswith("/#native")
    assert session_url("", "native") == ""
    value = thread_message("```python\n" + "x" * 3400 + "\n```", URL)
    sections = [block for block in value["blocks"] if block["type"] == "section"]
    assert all(len(block["text"]["text"]) <= 3000 for block in sections)
    assert sections[-1]["text"]["text"].endswith(f"\n```\n<{URL}|[↗︎]>")
    assert not any(block["type"] == "actions" for block in value["blocks"])
    assert sections[-1]["text"]["verbatim"] is True
    assert value["text"].endswith(URL)
    assert value["attachments"] == []


def test_empty_text_has_only_the_ambient_session_link():
    message = thread_message("", URL)
    assert message["blocks"] == [{
        "type": "section",
        "text": {"type": "mrkdwn", "text": f"<{URL}|[↗︎]>", "verbatim": True},
    }]
    assert message["text"] == "\n\nOpen session: " + URL
    assert message["attachments"] == []


def test_question_blocks_render_choices_and_precede_the_submit_action():
    from pydantic_ai.messages import ToolCallPart
    from pydantic_ai_harness.ask_user import AskUserRequest

    request = AskUserRequest.from_tool_call(ToolCallPart("ask_user_question", {"questions": [
        {
            "header": "Color", "question": "Choose a color?",
            "options": [{"label": "Red"}, {"label": "Blue", "description": "x" * 100}],
        },
        {
            "header": "Sizes", "question": "Choose sizes?", "multi_select": True,
            "options": [{"label": "S"}, {"label": "M"}, {"label": "L"}],
        },
    ]}, tool_call_id="questions"))
    questions = SlackQuestions.blocks([request])
    choices = [block["elements"][0] for block in questions if block["type"] == "actions"]
    assert [choice["type"] for choice in choices] == ["radio_buttons", "checkboxes"]
    assert [option["value"] for option in choices[0]["options"]] == ["0", "1"]
    assert len(choices[0]["options"][1]["description"]["text"]) == 75
    assert choices[0]["options"][1]["description"]["text"].endswith("…")
    assert choices[1]["options"][-1]["value"] == "2"
    assert [block["block_id"] for block in questions if block["type"] == "actions"] == [
        "moyai_question:0", "moyai_question:1",
    ]

    stacked = SlackQuestions.blocks([request, request])
    assert [block["block_id"] for block in stacked if block["type"] == "actions"] == [
        f"moyai_question:{index}" for index in range(4)
    ]

    submit = SlackQuestions.submit("turn-123")
    message = thread_message("Moyai needs your response.", URL, questions=questions, controls=[submit])
    assert message["blocks"][1:5] == questions
    assert message["blocks"][-1]["type"] == "actions"
    assert message["blocks"][-1]["elements"] == [submit]
    assert submit["action_id"] == SUBMIT_ACTION
    assert choices[0]["action_id"] == CHOICE_ACTION


@pytest.mark.parametrize("reference", [
    "Reference PR (not created or reviewed here): [{title}]({url}).",
    "Reference PR—not created or reviewed: [{title}]({url}).",
    "Reference PR: [{title}]({url})",
    "Reference: [{title}]({url})",
    "**PR:** [{title}]({url})",
    "- [{title}]({url})",
    "{url}",
])
def test_card_replaces_standalone_reference_line(reference):
    answer = "Both checks passed.\n\n" + reference.format(title="Keep native commentary", url=PR)
    message = thread_message(slack_text(answer), URL, cards=pr_cards(answer, URL))
    assert message["blocks"] == [{
        "type": "section",
        "text": {"type": "mrkdwn", "text": "Both checks passed.", "verbatim": True},
    }]
    assert PR.casefold() in message["text"].casefold()
    assert [item["text"]["text"] for item in buttons(message)] == ["View PR", "Open Moyai session"]
    assert message["blocks"][0]["text"]["text"] == "Both checks passed."


def test_reference_only_answer_is_a_card_without_empty_body():
    answer = f"[Changes]({PR})"
    message = thread_message(slack_text(answer), URL, cards=pr_cards(answer, URL))
    assert message["blocks"] == [] and len(message["attachments"]) == 1
    assert PR in message["text"]


def test_reference_cleanup_preserves_explanation_code_and_unrepresented_links():
    other = "https://github.com/BerriAI/moyai/pull/496"
    answer = (
        f"See [these changes]({PR}) for why cancellation is safe.\n\n"
        f"PR: [{PR}]({PR}) — do not merge until review.\n\n"
        f"```\nReference PR: {PR}\n```\n\n"
        f"Reference PR: {other}"
    )
    message = thread_message(slack_text(answer), URL, cards=pr_cards(PR, URL))
    assert message["blocks"][0]["text"]["text"] == slack_text(answer)


async def mention_context(runtime, active, thread, text, **source_changes):
    """Persist the same authored text/provenance pair that admission records."""
    from moyai.models import Message, MessageSource, new_id
    identity = new_id()
    async with runtime.database.sessions.begin() as db:
        db.add(Message(
            identity=identity, session_id=active[0].id, turn_id=active[1].id,
            author_id=active[1].actor_id, role='user', content=runtime.security.seal(text),
        ))
        await db.flush()
        db.add(MessageSource(message_identity=identity, kind='slack', data=runtime.security.seal({
            'kind': 'slack', 'team_id': thread.team_id, 'channel_id': thread.channel_id,
            'thread_ts': thread.thread_ts, **source_changes,
        })))

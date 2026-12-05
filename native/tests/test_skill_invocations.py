
import pytest
from fastapi import HTTPException

from moyai.preferences.settings_models import SettingSkill
from moyai.skill_invocations import has_invocations, references, slack_references
from moyai.skill_mentions import display_text, marker, mentions


@pytest.mark.parametrize(("prompt", "names"), [
    ("/team inspect", ["team"]), ("/personal:team /org:review inspect", ["personal:team", "org:review"]),
    ("Please explain /team", []), ("/workspace/file.py", []), ("`/team`", []),
])
def test_only_leading_skill_tokens_invoke(prompt, names):
    assert references(prompt)[0] == names


@pytest.mark.parametrize(("prompt", "names"), [
    ("can you use /team for this?", ["team"]),
    ("/team investigate", ["team"]),
    ("Please invoke /org:team, then /org:review!", ["org:team", "org:review"]),
    ("Apply the skill /team; preserve context.", ["team"]),
    ("use /team?", ["team"]),
    ("Can you use\n/team for this?", ["team"]),
    ("Explain /team", []),
    ("Don't use /team", []),
    ("do not run /team", []),
    ("Don't use the skill /team", []),
    ("Never apply skill /team", []),
    ("Don't use /tmp/file.py or /usr/bin", []),
    ("use /file.txt", []),
    ("use https://example.test/team", []),
    ("use </team> and <https://example.test|use /team>", []),
    ("use [/team](https://example.test) and [use /team][example]", []),
    ("[docs [nested] use /team](https://example.test)", []),
    ('"Example \\"then use /team" is quoted.', []),
    ('Example: "use /team" then investigate', []),
    ("Example: 'use /team'", []),
    ("Example: “use /team”", []),
    ("Example: ‘use /team’", []),
    ("use \\/team", []),
    ("`use /team`", []),
    ("```\nuse /team\n```", []),
    ("~~~\nuse /team\n~~~", []),
    ("    use /team", []),
    ("\tuse /team", []),
    ("> use /team", []),
    ("&gt; use /team", []),
    (">>> use /team\nuse /review", []),
    ("'use /team'\nActually use /review.", ["review"]),
])
def test_slack_explicit_references_exclude_literal_examples(prompt, names):
    assert [ref.reference for ref in slack_references(prompt)] == names


def test_slack_reference_limit():
    with pytest.raises(HTTPException, match="422"):
        slack_references("use " + " ".join(f"/skill-{index}" for index in range(9)))


@pytest.mark.parametrize("wrapper", [
    lambda token: "\\" + token,
    lambda token: "`" + token + "`",
    lambda token: "```\n" + token + "\n```",
    lambda token: "~~~\n" + token + "\n~~~",
    lambda token: "`unclosed " + token,
    lambda token: "    " + token,
    lambda token: "\t" + token,
])
def test_code_and_escaped_inline_markers_are_literal(wrapper):
    value = wrapper(marker("personal:team", "👥"))
    assert not has_invocations(value)
    assert not mentions(value)
    assert display_text(value) == value


def test_multiple_inline_references_preserve_prose_and_have_a_combined_limit():
    token = marker("personal:team", "👥")
    prompt = f"Please use {token} then {marker('org:team', 'code')} here."
    assert has_invocations(prompt)
    assert display_text(prompt) == "Please use /team then /team here."
    assert [row.reference for row in mentions(prompt)] == ["personal:team", "org:team"]
    with pytest.raises(HTTPException):
        has_invocations("Please use " + " ".join([token] * 9))


async def save_skill(runtime, actor_id, name="team", scope=None, content="Report the violet verification code."):
    async with runtime.database.sessions.begin() as db:
        row = SettingSkill(name=name, owner_id=actor_id, description="Synthetic team skill", scope_key=scope or actor_id,
                           content=runtime.security.seal(content), enabled=True)
        db.add(row)
        await db.flush()
        return row.id

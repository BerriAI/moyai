import hashlib
from typing import cast

import pytest
from pydantic import ValidationError
from temporalio.exceptions import ApplicationError

from moyai.api import ConnectionInput
from moyai.contracts import Grant, RunScope
from moyai.repository_instructions import file_text, with_repository_instructions
from moyai.runtime import Runtime


def download(text: str) -> list[str]:
    raw = text.encode()
    oid = hashlib.sha1(f"blob {len(raw)}\0".encode() + raw, usedforsecurity=False).hexdigest()
    return [f"successfully downloaded text file (SHA: {oid})", text]


def test_only_complete_bounded_github_text_is_accepted():
    text = "# Project guidance\nUse café in the example.\n"
    assert file_text(download(text)) == text
    for invalid in (download(text)[:1], [download(text)[0], text[:-1]], download("\0"),
                    download(""), download("x" * 65537), "rate limited", {"type": "dir"}):
        with pytest.raises((ValueError, TypeError)):
            file_text(invalid)


@pytest.mark.parametrize(("shared", "read_only", "tool"), [
    (False, True, "get_file_contents"), (True, False, "get_file_contents"), (True, True, "run_shell"),
])
def test_repository_binding_requires_a_shared_read_connection(shared: bool, read_only: bool, tool: str):
    with pytest.raises(ValidationError):
        ConnectionInput.model_validate({
            "name": "GitHub", "kind": "mcp", "credential": "", "shared": shared, "read_only": read_only,
            "policy": {"mcp": {"url": "https://example.com/mcp"},
                       "github_instructions": {"repository": "octocat/example", "tool": tool}},
        })


@pytest.mark.asyncio
async def test_unscoped_accounts_do_not_select_a_repository_and_ambiguity_stops_before_io():
    runtime = cast(Runtime, None)  # Both decisions must precede database or provider access.
    scope = RunScope("session", "turn", "actor", "model", grants=[Grant("a", "github", 1, "", policy={"oauth": True})])
    assert await with_repository_instructions(runtime, scope, "Hello") == "Hello"
    scope.grants += [Grant("b", "github", 1, "", policy={"product": {"repository_id": 1}}),
                     Grant("c", "mcp", 1, "", policy={"github_instructions": {"repository": "org/repo"}})]
    with pytest.raises(ApplicationError, match="Choose one GitHub repository"):
        await with_repository_instructions(runtime, scope, "Hello")

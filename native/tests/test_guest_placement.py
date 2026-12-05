"""Placement is server-owned and cannot fall through to a central model call."""

from __future__ import annotations

from dataclasses import replace

import pytest
from pydantic import TypeAdapter

from moyai.contracts import PreparedTurn, RunScope
from moyai.guest_lifecycle import assign_execution
from moyai.settings import Settings


@pytest.mark.parametrize(
    ("mode", "installed", "saved", "expected"),
    [
        ("existing", "lambda", None, "lambda_guest"),
        ("existing", "modal", "lambda", "lambda_guest"),
        ("existing", "lambda", "modal", "central"),
        ("existing", "lambda", "kubernetes", "central"),
        ("existing", "modal", None, "central"),
        ("standalone", "lambda", None, "central"),
        ("standalone", "modal", "lambda", "central"),
    ],
)
def test_ordinary_chat_placement_uses_recorded_computer(mode, installed, saved, expected):
    prepared = PreparedTurn(
        RunScope("session", "turn", "actor", "model"),
        "Text only.",
        workspace={"provider": saved, "id": "prior"} if saved else None,
    )
    assign_execution(prepared, Settings(_env_file=None, product_mode=mode, sandbox_provider=installed))
    assert prepared.execution == expected


def test_old_preparation_and_structured_reviews_retain_their_execution():
    old = TypeAdapter(PreparedTurn).validate_python(
        {
            "scope": {"session_id": "s", "turn_id": "t", "actor_id": "a", "model": "m"},
            "prompt": "p",
        }
    )
    assert old.execution == "central"
    for values in ({"attention": True}, {"discovery": True}, {"responsibility_id": "review"}):
        prepared = replace(old, scope=replace(old.scope, **values))
        assign_execution(prepared, Settings(_env_file=None, product_mode="existing", sandbox_provider="lambda"))
        assert prepared.execution == "central"

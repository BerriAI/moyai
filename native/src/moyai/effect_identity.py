"""Stable identity shared by workflow reservations and activity dispatch."""

import hashlib


def effect_identity(turn_id: str, run_id: str | None, tool_call_id: str) -> str:
    return hashlib.sha256(f"{turn_id}:{run_id}:{tool_call_id}".encode()).hexdigest()

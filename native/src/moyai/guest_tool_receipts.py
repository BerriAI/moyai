"""Retain one SDK tool result and assemble the next provider request in SDK order."""
from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, TypeAdapter
from pydantic_ai import DeferredToolRequests
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.messages import (
    ModelRequest,
    ModelRequestPart,
    RetryPromptPart,
    TextContent,
    ToolAvailabilityDeltaPart,
    ToolCallPart,
    ToolReturn,
    ToolReturnPart,
    UserPromptPart,
)

from .guest_contracts import GuestOperationConflict


# Existing v2 receipts (including completed helpers) contain just the return part.
# New compound results use the SDK's own message codec for media and typed parts.
class DeferredCallEvidence(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    disposition: Literal["external", "approval"]
    name: str
    call_id: str
    metadata: dict[str, Any] | None = None
    timestamp: datetime


_STORED = TypeAdapter(DeferredCallEvidence | ModelRequest | ToolReturnPart)


@dataclass(frozen=True)
class GuestToolReceipt:
    returned: ToolReturnPart | RetryPromptPart
    reveal: ToolAvailabilityDeltaPart | None = None
    content: UserPromptPart | None = None
    deferred: DeferredCallEvidence | None = None

    @classmethod
    def waiting(cls, pending: DeferredToolRequests, selected: ToolCallPart, timestamp: datetime) -> GuestToolReceipt:
        calls = [*pending.calls, *pending.approvals]
        if (len(calls) != 1 or (calls[0].tool_name, calls[0].tool_call_id) != (selected.tool_name, selected.tool_call_id)
                or set(pending.metadata) - {selected.tool_call_id}):
            raise GuestOperationConflict()
        evidence = DeferredCallEvidence(disposition="approval" if pending.approvals else "external",
                                        name=selected.tool_name, call_id=selected.tool_call_id,
                                        metadata=pending.metadata.get(selected.tool_call_id), timestamp=timestamp)
        return cls._from_evidence(evidence)

    @classmethod
    def _from_evidence(cls, evidence: DeferredCallEvidence) -> GuestToolReceipt:
        return cls(ToolReturnPart(evidence.name, 'Human input required.', tool_call_id=evidence.call_id,
                                  timestamp=evidence.timestamp), deferred=evidence)

    @classmethod
    def from_parts(cls, parts: Sequence[ModelRequestPart], name: str, call_id: str) -> GuestToolReceipt:
        if not parts or not isinstance(first := parts[0], (ToolReturnPart, RetryPromptPart)):
            raise GuestOperationConflict()
        if (first.tool_name, first.tool_call_id) != (name, call_id):
            raise GuestOperationConflict()
        rest = iter(parts[1:])
        part = next(rest, None)
        reveal = None
        if isinstance(part, ToolAvailabilityDeltaPart):
            if part.tool_call_id != call_id:
                raise GuestOperationConflict()
            reveal = part
            part = next(rest, None)
        if part is not None and not isinstance(part, UserPromptPart):
            raise GuestOperationConflict()
        if isinstance(part, UserPromptPart) and not isinstance(part.content, str) and any(
            isinstance(item, TextContent) and isinstance(item.metadata, dict)
            and ('moyai_parent_turn_id' in item.metadata or 'moyai_input_id' in item.metadata)
            for item in part.content
        ):
            # Only authenticated guidance can change dispatch ownership.
            raise GuestOperationConflict()
        if next(rest, None) is not None or (isinstance(first, RetryPromptPart) and (reveal or part)):
            raise GuestOperationConflict()
        return cls(first, reveal, part)

    @classmethod
    def decode(cls, data: bytes, name: str, call_id: str) -> GuestToolReceipt:
        stored = _STORED.validate_json(data)
        if isinstance(stored, DeferredCallEvidence):
            if (name, call_id) != (stored.name, stored.call_id):
                raise GuestOperationConflict()
            return cls._from_evidence(stored)
        return cls.from_parts(stored.parts if isinstance(stored, ModelRequest) else [stored], name, call_id)

    def encode(self) -> bytes:
        if self.deferred is not None:
            return _STORED.dump_json(self.deferred)
        if isinstance(self.returned, ToolReturnPart) and self.reveal is None and self.content is None:
            return _STORED.dump_json(self.returned)
        return _STORED.dump_json(ModelRequest(parts=assemble_tool_parts([self]), timestamp=self.returned.timestamp))

    def observed_at(self, timestamp: datetime) -> GuestToolReceipt:
        return replace(self, returned=replace(self.returned, timestamp=timestamp),
                       content=replace(self.content, timestamp=timestamp) if self.content else None)

    def as_external_result(self) -> ToolReturn | ToolFailed | RetryPromptPart:
        """Replay a settled physical result through ExternalToolset, without calling the tool."""
        if self.deferred is not None:
            raise GuestOperationConflict()
        part = self.returned
        if isinstance(part, RetryPromptPart):
            return part
        if part.outcome == 'failed' and isinstance(part.content, str):
            return ToolFailed(part.content)
        if part.outcome != 'success':
            raise GuestOperationConflict()
        return ToolReturn(part.content, metadata=part.metadata, content=self.content.content if self.content else None,
                          tools=self.reveal.tools_added if self.reveal else None)

    def worker_ack(self) -> ToolReturnPart:
        # The guest needs a graph acknowledgement, not a second copy of a screenshot
        # in Temporal history. The next provider step uses the full retained parts.
        part = self.returned
        if self.deferred is not None:
            return ToolReturnPart(self.deferred.name, 'Human input required.', tool_call_id=self.deferred.call_id,
                                  timestamp=self.deferred.timestamp, metadata={'moyai_guest_waiting': self.deferred.disposition})
        if isinstance(part, ToolReturnPart) and isinstance(part.content, str):
            return replace(part, metadata=None)
        return ToolReturnPart(part.tool_name or '', 'Tool result recorded.', tool_call_id=part.tool_call_id,
                              timestamp=part.timestamp,
                              outcome='failed' if isinstance(part, RetryPromptPart) else part.outcome)


def assemble_tool_parts(receipts: Iterable[GuestToolReceipt]) -> list[ModelRequestPart]:
    # The SDK emits tool returns/deltas in model-call order, then any user content.
    # Each individual SDK node already filtered names discovered in prior messages.
    parts: list[ModelRequestPart] = []
    content: list[UserPromptPart] = []
    revealed: set[str] = set()
    for receipt in receipts:
        if receipt.deferred is not None:
            raise GuestOperationConflict()
        parts.append(receipt.returned)
        if receipt.reveal is not None:
            names = [name for name in receipt.reveal.tools_added if name not in revealed]
            if names:
                parts.append(replace(receipt.reveal, tools_added=names))
                revealed.update(names)
        if receipt.content is not None:
            content.append(receipt.content)
    return [*parts, *content]

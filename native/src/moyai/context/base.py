from __future__ import annotations

from abc import ABC, abstractmethod
from typing import ClassVar

from ..contracts import RunScope


class ContextSource(ABC):
    name: ClassVar[str]

    def uses_provider(self, scope: RunScope) -> bool:
        """Conservatively reserve tool capacity unless the source is local."""
        return True

    @abstractmethod
    async def render(self, scope: RunScope) -> str:
        ...

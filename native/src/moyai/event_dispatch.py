"""Finite event scan rounds; durable domain transactions still own delivery."""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from sqlalchemy import Select, func, select

from .models import Event

if TYPE_CHECKING:
    from .database import Database

logger = logging.getLogger(__name__)


@dataclass
class EventDispatch:
    after: int = 0
    through: int | None = None

    async def drain(
        self, database: Database, query: Select, apply: Callable[..., Awaitable[Any]], *,
        limit: int, label: str,
    ) -> None:
        """The first selected column is the durable Event ID, in ascending order."""
        size = max(1, limit)
        async with database.sessions() as db:
            if self.through is None:
                self.through = await db.scalar(select(func.max(Event.id))) or 0
            identity = query.selected_columns[0]
            rows = list((await db.execute(query.where(
                identity > self.after, identity <= self.through,
            ).order_by(identity).limit(size))).all())
        for row in rows:
            # Cancellation must not retry a slow head before later work. The
            # finite round revisits unconsumed rows even under continuous load.
            self.after = row[0]
            try:
                await apply(*row)
            except Exception:
                logger.warning("%s event %s remains pending.", label, row[0], exc_info=True)
        if len(rows) < size:
            self.after, self.through = 0, None

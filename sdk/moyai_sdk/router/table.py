"""The router's whole state: setups, task metadata and pass/fail counts per (task, setup)."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from ..errors import UserError
from .models import BACKOFF_LEVELS, Cell, Counts, JSONDict, Level, Setup, TaskMeta

TABLE_VERSION = 1
GroupKey = tuple[Level, str]  # e.g. (Level.TYPE, "Security")


@dataclass
class Spend:
    """Observed cost and wall-clock time of one setup's counted runs."""

    usd: float = 0.0
    costed_runs: int = 0
    minutes: float = 0.0
    timed_runs: int = 0

    def add(self, cost: float | None, minutes: float | None) -> None:
        if cost is not None:
            self.usd += cost
            self.costed_runs += 1
        if minutes is not None:
            self.minutes += minutes
            self.timed_runs += 1

    @property
    def mean_minutes(self) -> float | None:
        return self.minutes / self.timed_runs if self.timed_runs else None

    def to_list(self) -> list[float]:
        return [self.usd, self.costed_runs, self.minutes, self.timed_runs]

    @classmethod
    def from_list(cls, row: Iterable[float]) -> Spend:
        usd, costed_runs, minutes, timed_runs = row
        return cls(float(usd), int(costed_runs), float(minutes), int(timed_runs))


class Table:
    def __init__(self) -> None:
        self.setups: dict[str, Setup] = {}
        self.tasks: dict[str, TaskMeta] = {}
        self.cells: dict[str, dict[str, Cell]] = {}
        self.spend: dict[str, Spend] = {}
        self._global: dict[str, Counts] = {}
        self._versions: dict[str, int] = {}  # setup -> bumped on every count change
        self._groups: dict[GroupKey, dict[str, Counts]] = {}

    # ---- writes ----

    def add_setup(self, setup: Setup) -> None:
        self.setups[setup.name] = setup

    def set_meta(self, task_key: str, meta: TaskMeta) -> None:
        if self.tasks.get(task_key) == meta:
            return
        self._index_task(task_key, -1)
        self.tasks[task_key] = meta
        self._index_task(task_key, 1)

    def add(self, task_key: str, setup: str, passes: int = 0, trials: int = 0, infra: int = 0) -> Cell:
        cell = self.cells.setdefault(task_key, {}).setdefault(setup, Cell())
        cell.add(passes, trials)
        cell.infra += infra
        self._index_cell(task_key, setup, passes, trials)
        return cell

    def add_spend(self, setup: str, cost: float | None = None, minutes: float | None = None) -> None:
        self.spend.setdefault(setup, Spend()).add(cost, minutes)

    # ---- reads ----

    def cell(self, task_key: str | None, setup: str) -> Cell:
        if task_key is None:
            return Cell()
        return self.cells.get(task_key, {}).get(setup) or Cell()

    def meta(self, task_key: str | None) -> TaskMeta:
        return self.tasks.get(task_key, TaskMeta()) if task_key is not None else TaskMeta()

    def global_counts(self, setup: str) -> Counts:
        return self._global.get(setup) or Counts()

    def group_counts(self, level: Level, values: Iterable[str], setup: str) -> Counts:
        total = Counts()
        for value in values:
            counts = self._groups.get((level, value), {}).get(setup)
            if counts is not None:
                total.add(counts.passes, counts.trials)
        return total

    def version(self, setup: str) -> int:
        return self._versions.get(setup, 0)

    def setup_cells(self, setup: str) -> list[Cell]:
        """Every task cell of one setup that has counted trials."""
        return [row[setup] for row in self.cells.values() if setup in row and row[setup].trials]

    def infra_count(self, setup: str) -> int:
        return sum(row[setup].infra for row in self.cells.values() if setup in row)

    def has_history(self, task_key: str | None) -> bool:
        return any(c.trials for c in self.cells.get(task_key, {}).values()) if task_key is not None else False

    def task_count(self) -> int:
        """Tasks with at least one counted run."""
        return sum(1 for row in self.cells.values() if any(c.trials for c in row.values()))

    # ---- derived indexes ----

    def _group_keys(self, task_key: str) -> list[GroupKey]:
        meta = self.meta(task_key)
        return [(level, value) for level in BACKOFF_LEVELS for value in meta.values(level)]

    def _index_cell(self, task_key: str, setup: str, passes: int, trials: int) -> None:
        if not (passes or trials):
            return
        self._versions[setup] = self._versions.get(setup, 0) + 1
        self._global.setdefault(setup, Counts()).add(passes, trials)
        for key in self._group_keys(task_key):
            self._groups.setdefault(key, {}).setdefault(setup, Counts()).add(passes, trials)

    def _index_task(self, task_key: str, sign: int) -> None:
        for key in self._group_keys(task_key):
            group = self._groups.setdefault(key, {})
            for setup, cell in self.cells.get(task_key, {}).items():
                group.setdefault(setup, Counts()).add(sign * cell.passes, sign * cell.trials)

    # ---- serialization ----

    def to_dict(self) -> JSONDict:
        return {
            "version": TABLE_VERSION,
            "setups": [s.to_dict() for s in self.setups.values()],
            "tasks": {task: meta.to_dict() for task, meta in self.tasks.items()},
            "cells": {t: {s: c.to_list() for s, c in row.items()} for t, row in self.cells.items()},
            "spend": {setup: spend.to_list() for setup, spend in self.spend.items()},
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> Table:
        if data.get("version", TABLE_VERSION) > TABLE_VERSION:
            raise UserError(
                f"Table version {data['version']} is newer than this moyai-sdk reads; upgrade moyai-sdk to open it"
            )
        table = cls()
        for row in data.get("setups", []):
            table.add_setup(Setup.from_dict(row))
        table.tasks = {task: TaskMeta.from_dict(meta) for task, meta in data.get("tasks", {}).items()}
        for task, row in data.get("cells", {}).items():
            for setup, (passes, trials, infra) in row.items():
                table.add(task, setup, passes, trials, infra)
        table.spend = {setup: Spend.from_list(row) for setup, row in data.get("spend", {}).items()}
        return table

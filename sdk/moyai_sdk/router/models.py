"""Plain data types shared by the router, the table and the estimator."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import asdict, dataclass, field
from enum import Enum
from typing import Any

JSONDict = dict[str, Any]  # a decoded JSON object; only read or written at a boundary


class Level(Enum):
    """Where an estimate's evidence comes from, coarse to fine."""

    PRIOR = "prior"  # no results at all
    GLOBAL = "global"  # the setup's record over every task
    TYPE = "type"  # tasks sharing this task's type
    TAGS = "tags"  # tasks sharing this task's tags
    TASK = "task"  # this task's own record


BACKOFF_LEVELS = (Level.TYPE, Level.TAGS)  # the levels that group tasks by metadata


@dataclass(frozen=True)
class TaskMeta:
    """What the router may know about a task besides its key."""

    type: str | None = None
    tags: tuple[str, ...] = ()

    def __bool__(self) -> bool:
        return self.type is not None or bool(self.tags)

    def values(self, level: Level) -> tuple[str, ...]:
        """The groups this task belongs to at one backoff level."""
        if level is Level.TYPE:
            return (self.type,) if self.type is not None else ()
        if level is Level.TAGS:
            return self.tags
        raise ValueError(f"{level} does not group tasks; use one of {BACKOFF_LEVELS}")

    def to_dict(self) -> JSONDict:
        data: JSONDict = {}
        if self.type is not None:
            data["type"] = self.type
        if self.tags:
            data["tags"] = list(self.tags)
        return data

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> TaskMeta:
        kind, tags = data.get("type"), data.get("tags") or ()
        return cls(None if kind is None else str(kind), (tags,) if isinstance(tags, str) else tuple(map(str, tags)))


@dataclass
class Setup:
    """One harness + model (+ effort) combination the router can choose."""

    name: str
    cost: float | None = None  # expected USD per run, if known
    harness: str | None = None
    model: str | None = None
    effort: str | None = None
    meta: JSONDict = field(default_factory=dict)

    def to_dict(self) -> JSONDict:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> Setup:
        return cls(
            name=data["name"],
            cost=data.get("cost"),
            harness=data.get("harness"),
            model=data.get("model"),
            effort=data.get("effort"),
            meta=dict(data.get("meta") or {}),
        )


@dataclass
class Counts:
    """Counted runs: passes out of trials."""

    passes: int = 0
    trials: int = 0

    def add(self, passes: int, trials: int) -> None:
        self.passes += passes
        self.trials += trials

    @property
    def rate(self) -> float | None:
        return self.passes / self.trials if self.trials else None


@dataclass
class Cell(Counts):
    """Outcome counts for one (task, setup). Infra failures are tracked but never count as trials."""

    infra: int = 0

    def to_list(self) -> list[int]:
        return [self.passes, self.trials, self.infra]


@dataclass
class Candidate:
    """One ranked option returned by Router.pick()."""

    setup: Setup
    estimate: float  # estimated pass probability
    cost: float  # USD per run charged in the utility; see cost_known
    utility: float  # estimate - cost_weight * cost
    score: float  # utility plus any exploration bonus; the ranking key
    level: Level  # finest level that had results
    passes: int  # passes at that level
    trials: int  # trials at that level
    cost_known: bool = True  # False: nothing is known, so cost is the pool's highest known cost, not 0

    @property
    def name(self) -> str:
        return self.setup.name

    def to_dict(self) -> JSONDict:
        return {
            "setup": self.name,
            "estimate": round(self.estimate, 4),
            "cost": round(self.cost, 4),
            "cost_known": self.cost_known,
            "utility": round(self.utility, 4),
            "level": self.level.value,
            "passes": self.passes,
            "trials": self.trials,
        }


@dataclass
class Pick:
    """Result of Router.pick(): the chosen setup, why, and every alternative in rank order."""

    task_key: str | None
    chosen: Candidate
    ranked: list[Candidate]
    reason: str
    explored: bool = False

    @property
    def setup(self) -> Setup:
        return self.chosen.setup

    @property
    def alternatives(self) -> list[Candidate]:
        return [c for c in self.ranked if c.name != self.chosen.name]

    def to_dict(self) -> JSONDict:
        return {
            "task_key": self.task_key,
            "setup": self.chosen.name,
            "reason": self.reason,
            "explored": self.explored,
            "ranked": [c.to_dict() for c in self.ranked],
        }


@dataclass(frozen=True)
class SetupStats:
    """What the router has learned about one setup."""

    setup: Setup
    passes: int
    runs: int  # counted runs; infra failures are separate
    infra: int
    tasks: int  # tasks with at least one counted run
    cost: float | None  # expected USD per run; None when no cost was registered or recorded
    minutes: float | None  # mean wall-clock minutes of timed runs

    @property
    def pass_rate(self) -> float | None:
        return self.passes / self.runs if self.runs else None

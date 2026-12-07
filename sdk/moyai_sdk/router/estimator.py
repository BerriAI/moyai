"""Pass-rate estimates with shrinkage down the backoff chain: prior -> global -> type/tags -> exact task."""

from __future__ import annotations

from dataclasses import dataclass

from .models import BACKOFF_LEVELS, Level, TaskMeta
from .table import Table


@dataclass(frozen=True)
class EstimatorConfig:
    """How strongly each level's record is pulled toward the level above it."""

    backoff: tuple[Level, ...] = ()  # opt-in metadata levels between global and task: Level.TYPE, Level.TAGS
    strength: float | None = None  # task-level prior strength; None tunes it per setup (see SetupStrength)
    strength_scale: float = 1.0  # multiplies the per-setup strength
    group_strength: float = 20.0
    global_strength: float = 1.0
    prior_rate: float = 0.5

    def __post_init__(self) -> None:
        wrong = [level for level in self.backoff if level not in BACKOFF_LEVELS]
        if wrong:
            raise ValueError(f"backoff takes only {BACKOFF_LEVELS}, got {wrong}")


@dataclass
class Estimate:
    mean: float
    level: Level  # finest level with data
    passes: int
    trials: int
    alpha: float  # Beta posterior at the finest level, for exploration
    beta: float


@dataclass(frozen=True)
class LevelRecord:
    """One level's record for a (task, setup), and how hard it is pulled toward the level above."""

    level: Level
    passes: float
    trials: float
    strength: float


class SetupStrength:
    """Per-setup prior strength, by method of moments on the setup's per-task pass rates.

    A setup whose pass rate barely varies by task gets a strong prior (trust its global record);
    an all-or-nothing setup gets a weak one (trust the task's own record).
    strength = scale * clip(g(1-g) / between-task variance - 1, 0.2, 30)
    """

    def __init__(self, table: Table, scale: float = 1.0, fallback: float = 3.0, min_tasks: int = 8) -> None:
        self.table = table
        self.scale = scale
        self.fallback = fallback
        self.min_tasks = min_tasks
        self._cache: dict[str, tuple[int, float]] = {}

    def of(self, setup: str) -> float:
        version = self.table.version(setup)
        cached = self._cache.get(setup)
        if cached is None or cached[0] != version:
            cached = (version, self._compute(setup))
            self._cache[setup] = cached
        return cached[1]

    def _compute(self, setup: str) -> float:
        cells = self.table.setup_cells(setup)
        if len(cells) < self.min_tasks:
            return self.fallback
        trials = sum(c.trials for c in cells)
        g = min(max(sum(c.passes for c in cells) / trials, 0.02), 0.98)
        rates = [c.passes / c.trials for c in cells]
        mean_rate = sum(rates) / len(rates)
        variance = sum((r - mean_rate) ** 2 for r in rates) / len(rates)
        between = max(variance - g * (1 - g) / max(trials / len(cells), 1), 1e-3)
        return self.scale * min(max(g * (1 - g) / between - 1, 0.2), 30.0)


class Estimator:
    """estimate = (passes + strength * parent estimate) / (trials + strength), applied at each level.

    Levels, coarse to fine: a fixed prior rate, the setup's global record, each level in config.backoff
    (records of other tasks sharing that type or those tags; none by default), then the exact task.
    """

    def __init__(self, table: Table, config: EstimatorConfig = EstimatorConfig()) -> None:
        self.table = table
        self.config = config
        self.setup_strength = SetupStrength(table, config.strength_scale)

    def task_strength(self, setup: str) -> float:
        if self.config.strength is None:
            return self.setup_strength.of(setup)
        return self.config.strength

    def estimate(self, task_key: str | None, setup: str, meta: TaskMeta | None = None) -> Estimate:
        """meta: the task's metadata for this pick; when None, what the table has stored for the task."""
        config = self.config
        mean, level, passes, trials = config.prior_rate, Level.PRIOR, 0, 0
        alpha, beta = config.global_strength * mean, config.global_strength * (1 - mean)
        for record in self._records(task_key, setup, self.table.meta(task_key) if meta is None else meta):
            alpha = record.passes + record.strength * mean
            beta = (record.trials - record.passes) + record.strength * (1 - mean)
            mean = alpha / (alpha + beta)
            if record.trials:
                level, passes, trials = record.level, round(record.passes), round(record.trials)
        return Estimate(mean, level, passes, trials, alpha, beta)

    def _records(self, task_key: str | None, setup: str, meta: TaskMeta) -> list[LevelRecord]:
        own = self.table.cell(task_key, setup)
        overall = self.table.global_counts(setup)
        records = [LevelRecord(Level.GLOBAL, overall.passes, overall.trials, self.config.global_strength)]
        records += [self._group_record(level, task_key, setup, meta) for level in self.config.backoff]
        records.append(LevelRecord(Level.TASK, own.passes, own.trials, self.task_strength(setup)))
        return records

    def _group_record(self, level: Level, task_key: str | None, setup: str, meta: TaskMeta) -> LevelRecord:
        """The record of other tasks sharing this task's values at one level; the task's own runs are taken out."""
        own = self.table.cell(task_key, setup)
        values = meta.values(level)
        group = self.table.group_counts(level, values, setup)
        counted = len(set(values) & set(self.table.meta(task_key).values(level)))  # groups already holding this task
        share = 1.0 / max(len(values), 1)  # several values (tags) count as one group of average size
        return LevelRecord(
            level,
            (group.passes - counted * own.passes) * share,
            (group.trials - counted * own.trials) * share,
            self.config.group_strength,
        )

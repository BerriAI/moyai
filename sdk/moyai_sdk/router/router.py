"""Router: pick a setup for a task from the table, record the outcome, repeat."""

from __future__ import annotations

import os
from collections.abc import Callable, Iterable, Mapping, Sequence
from typing import Any

from ..errors import NoSetupsError, UserError, unknown_name
from .estimator import Estimator, EstimatorConfig
from .exploration import Exploration
from .failures import FailureClass
from .models import Candidate, Level, Pick, Setup, SetupStats, TaskMeta
from .store import JSONFileStore, Store
from .table import Spend, Table

TIE = 1e-9
COST_PRIOR_RUNS = 5.0  # a registered cost counts like this many observed runs
DEFAULT_COST_WEIGHT = 0.01  # pass-rate points one USD is worth

_SOURCES = {
    Level.TASK: "this task's record",
    Level.GLOBAL: "its global record",
    Level.PRIOR: "no data yet (prior)",
    Level.TYPE: "tasks sharing its type",
    Level.TAGS: "tasks sharing its tags",
}


def _task_meta(meta: TaskMeta | Mapping[str, Any] | None) -> TaskMeta | None:
    return meta if meta is None or isinstance(meta, TaskMeta) else TaskMeta.from_dict(meta)


def _cost_text(candidate: Candidate) -> str:
    if candidate.cost_known:
        return f"cost ${candidate.cost:.2f}"
    return f"cost unknown so charged ${candidate.cost:.2f}, the highest known cost in the pool"


def _failure(failure: FailureClass | str | None) -> FailureClass | None:
    return FailureClass.parse(failure) if isinstance(failure, str) else failure


class Router:
    """Table-lookup router over harness + model setups.

    utility = estimated pass rate - cost_weight * expected cost; the highest utility wins and the
    cheapest setup wins ties. One pick per task: no checker, no second model call.
    A task with no history gets the best single setup by global record. Pass
    estimator=EstimatorConfig(backoff=(Level.TYPE, Level.TAGS)) to shrink through the records of tasks
    sharing that metadata first.
    """

    def __init__(
        self,
        setups: Iterable[Setup] | None = None,
        store: Store | None = None,
        *,
        cost_weight: float = DEFAULT_COST_WEIGHT,
        estimator: EstimatorConfig = EstimatorConfig(),
        explore: Exploration | None = None,
        autosave: bool = True,
    ) -> None:
        self.store = store
        self.cost_weight = cost_weight
        self.explore = explore
        self.autosave = autosave
        self._estimator_config = estimator
        self._bind(self._load_table())
        new = list(setups or ())
        if new:
            self.update(lambda table: [table.add_setup(setup) for setup in new])

    @classmethod
    def from_file(cls, path: str | os.PathLike[str], **kwargs: Any) -> Router:
        """Router backed by a JSON file; the file is created on the first save."""
        return cls(store=JSONFileStore(path), **kwargs)

    @classmethod
    def open(cls, path: str | os.PathLike[str], *, pool: str | Sequence[str] = "all", **kwargs: Any) -> Router:
        """Router backed by a JSON file that starts out seeded with the Terminal-Bench leaderboard.

        The seed is added only when the file holds no setups yet, so reopening keeps what was learned.
        """
        from .seeds import seed_router

        router = cls.from_file(path, **kwargs)
        return router if router.setups else seed_router(router, pool=pool)

    # ---- setups ----

    def register(
        self,
        name: str,
        cost: float | None = None,
        *,
        harness: str | None = None,
        model: str | None = None,
        effort: str | None = None,
        **meta: Any,
    ) -> Setup:
        setup = Setup(name=name, cost=cost, harness=harness, model=model, effort=effort, meta=meta)
        self.update(lambda table: table.add_setup(setup))
        return setup

    @property
    def setups(self) -> dict[str, Setup]:
        return self.table.setups

    def setup(self, name: str | Setup) -> Setup:
        key = name.name if isinstance(name, Setup) else name
        if key not in self.table.setups:
            raise unknown_name("setup", key, self.table.setups)
        return self.table.setups[key]

    def expected_cost(self, name: str) -> float | None:
        """Registered cost blended with recorded costs; None when neither exists, which is not the same as free."""
        registered = self.setup(name).cost
        spend = self.table.spend.get(name) or Spend()
        prior = COST_PRIOR_RUNS if registered is not None else 0.0
        runs = prior + spend.costed_runs
        return ((registered or 0.0) * prior + spend.usd) / runs if runs else None

    # ---- pick ----

    def pick(
        self,
        task_key: str | None = None,
        task_meta: TaskMeta | Mapping[str, Any] | None = None,
        pool: Sequence[str] | None = None,
        cost_weight: float | None = None,
    ) -> Pick:
        names = self._pool(pool)
        meta = _task_meta(task_meta)
        if task_key is not None and meta:
            self.table.set_meta(task_key, meta)
        weight = self.cost_weight if cost_weight is None else cost_weight
        costs = {name: self.expected_cost(name) for name in names}
        unknown_charge = max((cost for cost in costs.values() if cost is not None), default=0.0)
        candidates = [self._candidate(task_key, meta, name, weight, costs[name], unknown_charge) for name in names]
        greedy = self._rank(candidates, lambda c: c.utility)
        ranked = self._rank(candidates, lambda c: c.score)
        chosen = ranked[0]
        explored = self.explore is not None and chosen.name != greedy[0].name
        return Pick(task_key, chosen, ranked, self._reason(chosen, ranked, explored), explored)

    def _pool(self, pool: Sequence[str] | None) -> list[str]:
        names = list(self.table.setups) if pool is None else [self.setup(name).name for name in pool]
        if not names:
            raise NoSetupsError(
                "No setups to pick from. Register one with router.register(name, cost=...), "
                "or start seeded with Router.open(path)."
            )
        return names

    def _candidate(
        self,
        task_key: str | None,
        meta: TaskMeta | None,
        name: str,
        weight: float,
        known_cost: float | None,
        unknown_charge: float,
    ) -> Candidate:
        est = self.estimator.estimate(task_key, name, meta)
        cost = unknown_charge if known_cost is None else known_cost
        utility = est.mean - weight * cost
        score = self.explore.value(est) - weight * cost if self.explore else utility
        setup = self.table.setups[name]
        return Candidate(
            setup, est.mean, cost, utility, score, est.level, est.passes, est.trials, known_cost is not None
        )

    @staticmethod
    def _rank(candidates: list[Candidate], key: Callable[[Candidate], float]) -> list[Candidate]:
        ordered = sorted(candidates, key=lambda c: (-key(c), c.cost, c.name))
        tied = [c for c in ordered if key(c) >= key(ordered[0]) - TIE]
        first = min(tied, key=lambda c: (c.cost, c.name))
        return [first] + [c for c in ordered if c is not first]

    def _reason(self, chosen: Candidate, ranked: list[Candidate], explored: bool) -> str:
        text = (
            f"{chosen.name}: estimate {chosen.estimate:.1%} from {_SOURCES[chosen.level]} "
            f"({chosen.passes}/{chosen.trials} passed), {_cost_text(chosen)}, utility {chosen.utility:.3f}"
        )
        if explored and self.explore is not None:
            return text + f"; exploration ({self.explore.policy.value})"
        if len(ranked) > 1:
            text += f"; next is {ranked[1].name} at {ranked[1].utility:.3f}"
        return text

    # ---- record ----

    def record(
        self,
        task_key: str,
        setup: str | Setup,
        passed: bool,
        cost: float | None = None,
        minutes: float | None = None,
        failure: FailureClass | str | None = None,
        task_meta: TaskMeta | Mapping[str, Any] | None = None,
    ) -> None:
        """Add one outcome.

        passed=False counts as a failed trial unless failure is an infra class (FailureClass.is_infra), which is
        logged and never counted. A verifier that finished and rejected the work is a failed trial: leave failure
        unset or pass VERIFIER_FAILED. VERIFIER_CRASHED is only for a verifier that broke before giving a verdict.
        cost=None means the cost is unknown: the run is counted but leaves the setup's expected cost untouched.
        """
        name = setup.name if isinstance(setup, Setup) else setup
        meta = _task_meta(task_meta)
        failure = _failure(failure)
        infra = not passed and failure is not None and failure.is_infra

        def apply(table: Table) -> None:
            if name not in table.setups:
                raise unknown_name("setup", name, table.setups)
            if meta:
                table.set_meta(task_key, meta)
            if infra:
                table.add(task_key, name, infra=1)
                return
            table.add(task_key, name, passes=int(passed), trials=1)
            table.add_spend(name, cost, minutes)

        self.update(apply)

    # ---- what it has learned ----

    def stats(self) -> list[SetupStats]:
        """One row per setup, best pass rate first; setups with no runs come last."""
        rows = [self._setup_stats(setup) for setup in self.table.setups.values()]
        return sorted(
            rows, key=lambda row: (row.pass_rate is None, -(row.pass_rate or 0.0), row.cost or 0.0, row.setup.name)
        )

    def _setup_stats(self, setup: Setup) -> SetupStats:
        counts = self.table.global_counts(setup.name)
        spend = self.table.spend.get(setup.name) or Spend()
        return SetupStats(
            setup=setup,
            passes=counts.passes,
            runs=counts.trials,
            infra=self.table.infra_count(setup.name),
            tasks=len(self.table.setup_cells(setup.name)),
            cost=self.expected_cost(setup.name),
            minutes=spend.mean_minutes,
        )

    def __repr__(self) -> str:
        runs = sum(self.table.global_counts(name).trials for name in self.table.setups)
        where = f", store={self.store!r}" if self.store is not None else ""
        return f"Router({len(self.table.setups)} setups, {self.table.task_count()} tasks, {runs} counted runs{where})"

    # ---- persistence ----

    def save(self, path: str | os.PathLike[str] | None = None) -> None:
        store = JSONFileStore(path) if path else self.store
        if store is None:
            raise UserError("No store to save to. Pass a path: router.save('router.json').")
        store.save(self.table.to_dict())

    def load(self, path: str | os.PathLike[str] | None = None) -> None:
        store = JSONFileStore(path) if path else self.store
        data = store.load() if store else None
        if data is None:
            raise FileNotFoundError(f"Nothing to load from {store!r}; save a router there first.")
        self._bind(Table.from_dict(data))

    def update(self, change: Callable[[Table], object]) -> None:
        """Apply a change to the table; with a store and autosave, as a locked read-modify-write."""
        if self.store is None or not self.autosave:
            change(self.table)
            return
        with self.store.lock():
            data = self.store.load()
            if data is not None:
                self._bind(Table.from_dict(data))
            change(self.table)
            self.store.save(self.table.to_dict())

    def _load_table(self) -> Table:
        data = self.store.load() if self.store else None
        return Table.from_dict(data) if data else Table()

    def _bind(self, table: Table) -> None:
        self.table = table
        self.estimator = Estimator(table, self._estimator_config)

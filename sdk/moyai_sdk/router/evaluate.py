"""Offline evaluator: replay leaderboard trials through the shipped Router and compare to a baseline.

Modes
  heldout          build the table from k trials of every (task, setup), score each pick on the other trials
  leave-task-out   route each task with all of its own results removed (the unseen-task case)
  online           warm-start with k trials, then learn only from the router's own picks

Run: python -m moyai_sdk.router.evaluate --mode heldout --pool frontier4
"""

from __future__ import annotations

import argparse
import json
import random
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from types import MappingProxyType
from typing import Any

from .estimator import EstimatorConfig
from .exploration import Exploration, ExplorationPolicy
from .models import Candidate, Level
from .router import DEFAULT_COST_WEIGHT, Router
from .seeds import Seed, load_seed

DEFAULT_BASELINE = "GitHub Copilot + Copilot Fusion (max)"
Trials = dict[str, dict[str, list[bool]]]  # task -> setup -> pass/fail per trial
Samples = tuple[list[float], list[float]]  # per-split scores and costs
EstimatorChanges = Mapping[str, Any]  # EstimatorConfig fields to replace
SINGLE_SETUP_VARIANT = "router, fixed strength 3 (prototype)"  # its table also names the best single setup
NO_CHANGES: EstimatorChanges = MappingProxyType({})
DEFAULT_REFERENCE = "Codex + GPT-6.2 Sol (max)"


@dataclass
class Score:
    name: str
    score: float
    cost: float
    lo: float | None = None
    hi: float | None = None

    def line(self, baseline: Score | None = None) -> str:
        interval = f" [{self.lo:.1%}, {self.hi:.1%}]" if self.lo is not None else ""
        text = f"{self.name:<46} {self.score:6.1%}{interval:<17} ${self.cost:5.2f}"
        if baseline is not None and baseline is not self:
            text += (
                f"   {100 * (self.score - baseline.score):+5.1f} pts, {self.cost / baseline.cost:.2f}x cost vs baseline"
            )
        return text


def mean(values: Sequence[float]) -> float:
    return sum(values) / len(values)


def percentile(values: Sequence[float], q: float) -> float:
    ordered = sorted(values)
    pos = q * (len(ordered) - 1)
    low = int(pos)
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (pos - low)


def summarize(name: str, scores: Sequence[float], costs: Sequence[float]) -> Score:
    if len(scores) < 2:
        return Score(name, mean(scores), mean(costs))
    return Score(name, mean(scores), mean(costs), percentile(scores, 0.025), percentile(scores, 0.975))


class Replay:
    """Leaderboard trials as pass/fail lists, plus helpers to build routers from subsets of them."""

    def __init__(
        self,
        seed: Seed,
        pool: Sequence[str],
        cost_weight: float = DEFAULT_COST_WEIGHT,
        estimator: EstimatorConfig = EstimatorConfig(),
    ) -> None:
        self.seed = seed
        self.pool = list(pool)
        self.tasks = sorted(seed.tasks)
        self.cost_weight = cost_weight
        self.estimator = estimator
        self.setups = {s.name: s for s in seed.setups + seed.baselines}
        self.outcomes = {t: {n: [tr.passed for tr in seed.trials(t, n)] for n in self.pool} for t in self.tasks}

    def router(self, changes: EstimatorChanges = NO_CHANGES, explore: Exploration | None = None) -> Router:
        router = Router(
            [self.setups[n] for n in self.pool],
            cost_weight=self.cost_weight,
            estimator=replace(self.estimator, **changes),
            explore=explore,
        )
        for task in self.tasks:
            router.table.set_meta(task, self.seed.tasks[task])
        return router

    def shuffled(self, rng: random.Random) -> Trials:
        return {t: {n: rng.sample(row[n], len(row[n])) for n in self.pool} for t, row in self.outcomes.items()}

    def fixed(self, name: str) -> Score:
        """A single setup (or a baseline router on the leaderboard) on all of its trials."""
        trials = [tr.passed for t in self.tasks for tr in self.seed.trials(t, name)]
        return Score(name, mean(trials), self.setups[name].cost or 0.0)

    # ---- heldout ----

    def heldout(self, train_trials: int, seeds: int, base_seed: int = 20261206) -> list[Score]:
        variants: dict[str, EstimatorChanges] = {
            "router, per-setup strength (default)": {},
            SINGLE_SETUP_VARIANT: {"strength": 3.0},
        }
        rng = random.Random(base_seed)
        routed: dict[str, Samples] = {label: ([], []) for label in variants}
        single: Samples = ([], [])
        for _ in range(seeds):
            trials = self.shuffled(rng)
            routers = {label: self._trained(trials, train_trials, changes) for label, changes in variants.items()}
            for label, router in routers.items():
                picks = {task: router.pick(task).chosen for task in self.tasks}
                self._score(routed[label], trials, picks, train_trials)
            best = routers[SINGLE_SETUP_VARIANT].pick(None).chosen
            self._score(single, trials, {task: best for task in self.tasks}, train_trials)
        return [summarize(label, *routed[label]) for label in variants] + [
            summarize("best single setup (picked on the same trials)", *single)
        ]

    def _trained(
        self, trials: Trials, k: int, changes: EstimatorChanges = NO_CHANGES, explore: Exploration | None = None
    ) -> Router:
        router = self.router(changes, explore)
        for task in self.tasks:
            for name in self.pool:
                seen = trials[task][name][:k]
                router.table.add(task, name, passes=sum(seen), trials=len(seen))
        return router

    @staticmethod
    def _score(into: Samples, trials: Trials, picks: dict[str, Candidate], k: int) -> None:
        into[0].append(mean([mean(trials[task][pick.name][k:]) for task, pick in picks.items()]))
        into[1].append(mean([pick.cost for pick in picks.values()]))

    # ---- leave-task-out ----

    def leave_task_out(self, variants: Mapping[str, EstimatorChanges]) -> list[Score]:
        rows = []
        for label, changes in variants.items():
            scores: list[float] = []
            costs: list[float] = []
            for held in self.tasks:
                router = self.router(changes)
                for task in self.tasks:
                    if task == held:
                        continue
                    for name in self.pool:
                        seen = self.outcomes[task][name]
                        router.table.add(task, name, passes=sum(seen), trials=len(seen))
                pick = router.pick(held, self.seed.tasks[held]).chosen
                scores.append(mean(self.outcomes[held][pick.name]))
                costs.append(pick.cost)
            rows.append(Score(label, mean(scores), mean(costs)))
        return rows

    # ---- online ----

    def online(
        self, warm_trials: int, seeds: int, policy: ExplorationPolicy | None, base_seed: int = 20261206
    ) -> list[Score]:
        """Each round is one run per task; the router sees only the outcome of the setup it picked."""
        rounds = min(len(v) for row in self.outcomes.values() for v in row.values()) - warm_trials
        rng = random.Random(base_seed)
        per_round: list[Samples] = [([], []) for _ in range(rounds)]
        for i in range(seeds):
            trials = self.shuffled(rng)
            explore = Exploration(policy, seed=base_seed + i) if policy else None
            router = self._trained(trials, warm_trials, explore=explore)
            for r in range(rounds):
                passed: list[float] = []
                costs: list[float] = []
                for task in self.tasks:
                    pick = router.pick(task).chosen
                    outcome = trials[task][pick.name][warm_trials + r]
                    router.record(task, pick.name, outcome)
                    passed.append(outcome)
                    costs.append(pick.cost)
                per_round[r][0].append(mean(passed))
                per_round[r][1].append(mean(costs))
        label = f"{policy.value if policy else 'greedy'}, warm-start {warm_trials}"
        return [summarize(f"{label}: own run {r + 1}", *per_round[r]) for r in range(rounds)]


LEAVE_TASK_OUT_VARIANTS: dict[str, EstimatorChanges] = {
    "best single setup by global record (default)": {"backoff": ()},
    "opt-in backoff: type -> global": {"backoff": (Level.TYPE,)},
    "opt-in backoff: type -> tags -> global": {"backoff": (Level.TYPE, Level.TAGS)},
}


def run(args: argparse.Namespace) -> dict[str, Any]:
    seed = load_seed(args.seed_file)
    pool = [n.strip() for n in args.pool.split(";")] if ";" in args.pool else seed.names(args.pool)
    replay = Replay(seed, pool, args.cost_weight, EstimatorConfig(strength_scale=args.strength_scale))
    explore = ExplorationPolicy.parse(args.explore) if args.explore else None
    baseline = replay.fixed(args.baseline) if args.baseline else None
    reference = replay.fixed(args.reference) if args.reference else None
    out: dict[str, Any] = {"pool": args.pool, "setups": len(pool), "tasks": len(replay.tasks), "sections": {}}

    def section(title: str, rows: list[Score]) -> None:
        print(f"\n== {title} ==")
        for row in rows + [r for r in (reference, baseline) if r is not None]:
            print(row.line(baseline))
        out["sections"][title] = [asdict(r) for r in rows]

    print(
        f"{seed.name}: {len(replay.tasks)} tasks, pool '{args.pool}' ({len(pool)} setups), "
        f"cost weight {args.cost_weight}/USD"
    )
    if args.mode in ("heldout", "all"):
        for k in args.train_trials:
            section(
                f"heldout: table from {k} trials, scored on the rest, {args.seeds} splits",
                replay.heldout(k, args.seeds),
            )
    if args.mode in ("leave-task-out", "all"):
        section("leave-task-out: no results for the routed task", replay.leave_task_out(LEAVE_TASK_OUT_VARIANTS))
        print(
            "note: leave-one-out is biased against 'best by global record' when two setups are near-tied: removing a\n"
            "task a setup passed lowers its record, so it loses the pick exactly on tasks it passes. With the full\n"
            "seed the unseen-task pick is one fixed setup; its row is the fixed single setup above the baseline."
        )
    if args.mode in ("online", "all"):
        section(
            f"online: learns from its own picks only, {args.online_seeds} seeds",
            replay.online(args.warm_trials, args.online_seeds, explore),
        )
    out["baseline"] = asdict(baseline) if baseline else None
    out["reference"] = asdict(reference) if reference else None
    return out


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--mode", choices=("heldout", "leave-task-out", "online", "all"), default="all")
    parser.add_argument("--pool", default="mid8", help='"mid8", "frontier4", "all", or setup names separated by ";"')
    parser.add_argument("--seed-file", help="seed JSON (default: bundled Terminal-Bench 4.1)")
    parser.add_argument("--train-trials", type=int, nargs="+", default=[3])
    parser.add_argument("--seeds", type=int, default=300)
    parser.add_argument("--cost-weight", type=float, default=0.01)
    parser.add_argument("--strength-scale", type=float, default=1.0, help="scale of the per-setup prior strength")
    parser.add_argument("--baseline", default=DEFAULT_BASELINE, help="named baseline row; '' for none")
    parser.add_argument("--reference", default=DEFAULT_REFERENCE, help="fixed single setup to show; '' for none")
    parser.add_argument("--warm-trials", type=int, default=1)
    parser.add_argument("--online-seeds", type=int, default=30)
    parser.add_argument("--explore", choices=[policy.value for policy in ExplorationPolicy], default=None)
    parser.add_argument("--json", help="write results to this file")
    args = parser.parse_args(argv)
    result = run(args)
    if args.json:
        with open(args.json, "w") as handle:
            json.dump(result, handle, indent=1)


if __name__ == "__main__":
    main()

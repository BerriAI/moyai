"""Terminal-Bench leaderboard seed: build it from a leaderboard export, load it, and fill a router with it.

The bundled file is Terminal-Bench 4.1 (66 tasks x 69 setups x 5 trials, fetched 2026-12-06). Costs are
per-setup averages (published total USD / published trial count), not per-trial costs.
"""

from __future__ import annotations

import argparse
import json
import string
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path

from ...errors import unknown_name
from ..failures import FailureClass, classify_exception
from ..models import JSONDict, Setup, TaskMeta
from ..router import Router
from ..table import Table

BUNDLED = Path(__file__).parent / "data" / "terminal_bench_4_1.json"
BASELINE_HARNESSES = ("github copilot",)  # routers themselves; kept as baselines, never in the pool
FRONTIER4 = (
    "Codex + GPT-6.2 Sol (max)",
    "Codex + GPT-6.2 Astra (max)",
    "Claude Code + Opus 5.5 (max)",
    "Antigravity CLI + Gemini 4 Carbon (high)",
)
MID8 = FRONTIER4 + (
    "Claude Code + Kimi K3.1 Pro (max)",
    "Claude Code + GLM 5.4 (max)",
    "Claude Code + DeepSeek V4.1 Flash 1017 (max)",
    "mini-swe-agent + Qwen4 Max (xhigh)",
)
POOLS = {"frontier4": FRONTIER4, "mid8": MID8}
DEFAULT_POOL = "mid8"
ALL_POOL = ("all", "all68")  # every non-baseline setup


@dataclass
class Trial:
    passed: bool
    failure: FailureClass | None = None  # set for failed trials that ended in an exception


class Seed:
    def __init__(self, data: JSONDict) -> None:
        self.name: str = data["name"]
        self.source: JSONDict = data.get("source", {})
        self.tasks: dict[str, TaskMeta] = {task: TaskMeta.from_dict(meta) for task, meta in data["tasks"].items()}
        self._codes: dict[str, str | None] = data["codes"]
        self._trials: dict[str, list[str]] = data["trials"]
        self._rows: list[JSONDict] = data["setups"]
        self._index = {row["name"]: i for i, row in enumerate(self._rows)}
        self.setups = [self._setup(row) for row in self._rows if not row.get("baseline")]
        self.baselines = [self._setup(row) for row in self._rows if row.get("baseline")]

    @staticmethod
    def _setup(row: JSONDict) -> Setup:
        meta = {"leaderboard_row": row.get("row"), "leaderboard_accuracy": row.get("accuracy")}
        return Setup(row["name"], row["cost"], row["harness"], row["model"], row["effort"], meta)

    def names(self, pool: str | None = None) -> list[str]:
        """Setup names for a preset: "mid8" (default), "frontier4" or "all" (every non-baseline setup)."""
        pool = pool or DEFAULT_POOL
        if pool in ALL_POOL:
            return [s.name for s in self.setups]
        if pool not in POOLS:
            raise unknown_name("pool", pool, (*POOLS, ALL_POOL[0]))
        return list(POOLS[pool])

    def trials(self, task: str, setup: str) -> list[Trial]:
        return [self._decode(code) for code in self._trials[task][self._index[setup]]]

    def _decode(self, code: str) -> Trial:
        if code == "p":
            return Trial(True)
        return Trial(False, classify_exception(self._codes.get(code)))


def load_seed(path: str | None = None) -> Seed:
    return Seed(json.loads(Path(path or BUNDLED).read_text()))


def seed_router(
    router: Router,
    seed: Seed | None = None,
    *,
    pool: str | Sequence[str] | None = None,
    max_trials: int | None = None,
    with_meta: bool = True,
) -> Router:
    """Register the seed's setups and add its results to the router's table.

    pool: a preset name ("mid8" by default, "frontier4", "all") or a list of setup names.
    Every non-pass counts as a failure, which is the leaderboard's own scoring.
    """
    seed = seed or load_seed()
    names = seed.names(pool) if pool is None or isinstance(pool, str) else list(pool)
    by_name = {s.name: s for s in seed.setups}
    for name in names:
        if name not in by_name:
            raise unknown_name("seed setup", name, by_name)

    def fill(table: Table) -> None:
        for name in names:
            table.add_setup(by_name[name])
        for task in seed.tasks:
            if with_meta:
                table.set_meta(task, seed.tasks[task])
            for name in names:
                trials = seed.trials(task, name)[:max_trials]
                table.add(task, name, passes=sum(t.passed for t in trials), trials=len(trials))

    router.update(fill)
    return router


# ---- building a seed file from a leaderboard export ----


def setup_name(harness: str, model: str, effort: str | None) -> str:
    return f"{harness} + {model} ({effort})" if effort and effort != "none" else f"{harness} + {model}"


def build_seed(waffle: JSONDict, arms: list[JSONDict], tags: dict[str, dict[str, str]] | None = None) -> JSONDict:
    """waffle: per-trial leaderboard export; arms: one row per setup with harness, model, effort, usd_per_task."""
    rows = [
        {
            "name": setup_name(a["harness"], a["model"], a.get("effort")),
            "harness": a["harness"],
            "model": a["model"],
            "effort": a.get("effort"),
            "cost": round(a["usd_per_task"], 4),
            "row": a["row"],
            "accuracy": round(a["accuracy"], 4),
            "baseline": a["harness"].lower() in BASELINE_HARNESSES,
        }
        for a in arms
    ]
    letters = iter(c for c in string.ascii_letters if c not in "pf")
    codes: dict[str, str | None] = {"p": None, "f": None}
    by_error: dict[str, str] = {}
    tasks: dict[str, JSONDict] = {}
    trials: dict[str, list[str]] = {}
    for domain in waffle["doms"]:
        for task in domain["tasks"]:
            meta: JSONDict = {"type": domain["name"]}
            if tags and task["task"] in tags:
                meta["tags"] = [f"{k}={v}" for k, v in sorted(tags[task["task"]].items())]
            tasks[task["task"]] = meta
            trials[task["task"]] = [_encode(task["ts"], row["row"], codes, by_error, letters) for row in rows]
    return {
        "name": waffle.get("leaderboard", {}).get("title", "leaderboard"),
        "source": waffle.get("source", {}),
        "cost_basis": "per-setup average: published total USD / published trial count",
        "codes": codes,
        "setups": rows,
        "tasks": tasks,
        "trials": trials,
    }


def _encode(
    task_trials: list[JSONDict],
    row: str,
    codes: dict[str, str | None],
    by_error: dict[str, str],
    letters: Iterator[str],
) -> str:
    out = []
    for trial in task_trials:
        if trial["r"] != row:
            continue
        error = (trial.get("e") or "").split(":")[0] or None
        if trial["o"] == "p" or error is None:
            out.append("p" if trial["o"] == "p" else "f")
            continue
        if error not in by_error:
            by_error[error] = next(letters)
            codes[by_error[error]] = error
        out.append(by_error[error])
    return "".join(out)


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Build a moyai-sdk router seed file from a leaderboard export.")
    parser.add_argument("--waffle", required=True, help="per-trial export, e.g. tbench-waffle-4-1-0.json")
    parser.add_argument("--arms", required=True, help="JSON with an 'arms' list (harness, model, effort, usd_per_task)")
    parser.add_argument("--tags", help="optional JSON of task -> {attribute: value}")
    parser.add_argument("-o", "--out", required=True)
    args = parser.parse_args(argv)
    arms = json.loads(Path(args.arms).read_text())
    seed = build_seed(
        json.loads(Path(args.waffle).read_text()),
        arms["arms"] if isinstance(arms, dict) else arms,
        json.loads(Path(args.tags).read_text()) if args.tags else None,
    )
    Path(args.out).write_text(json.dumps(seed, separators=(",", ":")))
    print(f"wrote {args.out}: {len(seed['tasks'])} tasks, {len(seed['setups'])} setups")


if __name__ == "__main__":
    main()

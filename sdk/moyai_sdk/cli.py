"""moyai-sdk: run a task, see what the router has learned, see what it would pick."""

from __future__ import annotations

import argparse
import asyncio
import sys
from collections.abc import Sequence
from dataclasses import fields

from . import engine
from .errors import MoyaiSDKError
from .router import Pick, Router, SetupStats
from .types import (
    AUTO,
    AssistantMessage,
    Message,
    MoyaiAgentOptions,
    Prefer,
    ResultMessage,
    RunOptions,
    SystemMessage,
    TextBlock,
    ToolUseBlock,
)

VERDICT = {True: "passed", False: "failed", None: "not verified (nothing recorded)"}


def _add_run_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--model", default=AUTO, help='model to pin; default "auto" lets the router pick')
    parser.add_argument("--harness", help="harness to pin, e.g. Codex")
    parser.add_argument("--effort", choices=("low", "medium", "high", "xhigh", "max"))
    parser.add_argument("--task-key", help="stable name of a repeatable job, so its history accumulates")
    parser.add_argument("--max-budget-usd", type=float, help="only pick setups expected to cost at most this")
    parser.add_argument("--prefer", choices=[prefer.value for prefer in Prefer], default=Prefer.QUALITY.value)
    parser.add_argument("--state", help="router file; default ~/.moyai/sdk/router.json")


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="moyai-sdk", description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    run = commands.add_parser("run", help="route a task to a harness + model and run it")
    run.add_argument("task", help="what to do, in plain language")
    run.add_argument("--cwd", default=".", help="directory the agent works in")
    run.add_argument("--verify", help='command that decides pass or fail, e.g. "pytest -q"')
    run.add_argument("--permission-mode", choices=("default", "acceptEdits", "plan", "bypassPermissions"))
    run.add_argument("--max-turns", type=int)
    _add_run_options(run)
    explain = commands.add_parser("explain", help="show the ranked setups and why the first one would be picked")
    _add_run_options(explain)
    stats = commands.add_parser("stats", help="per-setup pass rate, cost and runs")
    stats.add_argument("--state", help="router file; default ~/.moyai/sdk/router.json")
    return parser


def _options(args: argparse.Namespace) -> MoyaiAgentOptions:
    names = {option.name for option in fields(MoyaiAgentOptions)}
    given = {name: value for name, value in vars(args).items() if name in names and value is not None}
    return MoyaiAgentOptions(**given)


def format_message(message: Message) -> str | None:
    """One line for a streamed message, or None when it has nothing worth a line."""
    if isinstance(message, SystemMessage) and message.subtype == "init":
        data = message.data
        skipped = "".join(f"\n[skipped] {name}: {why}" for name, why in data["skipped_harnesses"].items())
        return f"[route] {data['setup']} (model {data['model']})\n[why] {data['reason']}{skipped}"
    if isinstance(message, AssistantMessage):
        lines = [
            block.text if isinstance(block, TextBlock) else f"[tool] {block.name} {block.input}"
            for block in message.content
            if isinstance(block, (TextBlock, ToolUseBlock))
        ]
        return "\n".join(lines) or None
    if isinstance(message, ResultMessage):
        cost = "unknown" if message.total_cost_usd is None else f"${message.total_cost_usd:.4f}"
        seconds = message.duration_ms / 1000
        return f"[result] {VERDICT[message.passed]}, cost {cost}, {seconds:.1f}s, {message.harness} + {message.model}"
    return None


async def _run(args: argparse.Namespace) -> int:
    options = _options(args)
    result: ResultMessage | None = None
    async for message in engine.run(args.task, options, engine.open_router(options.state), options.system_prompt):
        line = format_message(message)
        if line:
            print(line, flush=True)
        if isinstance(message, ResultMessage):
            result = message
    return 0 if result is not None and not result.is_error and result.passed is not False else 1


def _cost(cost: float | None, known: bool = True) -> str:
    if cost is None:
        return "unknown"
    return f"{cost:.2f}" if known else f"?{cost:.2f}"


def format_pick(pick: Pick, skipped: dict[str, str]) -> str:
    lines = [
        f"pick: {pick.setup.name}",
        f"why:  {pick.reason}",
        "",
        f"{'#':>2}  {'setup':<44} {'est.':>6} {'cost':>7} {'utility':>8}  from",
    ]
    lines += [
        f"{rank:>2}  {c.name:<44} {c.estimate:>6.1%} {_cost(c.cost, c.cost_known):>7} {c.utility:>8.3f}  "
        f"{c.level.value} {c.passes}/{c.trials}"
        for rank, c in enumerate(pick.ranked, start=1)
    ]
    if not all(c.cost_known for c in pick.ranked):
        lines.append("?: cost unknown, charged at the highest known cost in the pool")
    lines += [f"skipped harness {name}: {why}" for name, why in skipped.items()]
    return "\n".join(lines)


def format_stats(router: Router) -> str:
    def row(stats: SetupStats) -> str:
        rate = "-" if stats.pass_rate is None else f"{stats.pass_rate:.1%}"
        minutes = "-" if stats.minutes is None else f"{stats.minutes:.1f}"
        counts = f"{stats.runs:>5} {stats.tasks:>6} {stats.infra:>6}"
        return f"{stats.setup.name:<44} {rate:>6} {counts} {_cost(stats.cost):>7} {minutes:>7}"

    header = f"{'setup':<44} {'pass':>6} {'runs':>5} {'tasks':>6} {'infra':>6} {'cost':>7} {'minutes':>7}"
    return "\n".join([repr(router), header, *map(row, router.stats())])


def main(argv: Sequence[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        if args.command == "run":
            return asyncio.run(_run(args))
        router = engine.open_router(args.state)
        if args.command == "stats":
            print(format_stats(router))
        else:
            options: RunOptions = _options(args)
            planned = engine.plan(options, router)
            print(format_pick(planned.pick, planned.skipped))
    except MoyaiSDKError as error:
        print(f"moyai-sdk: {error}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())

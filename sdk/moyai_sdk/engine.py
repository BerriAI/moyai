"""The one implementation behind both fronts: pick a setup, run its harness, verify, record."""

from __future__ import annotations

import asyncio
import inspect
import os
import time
from collections.abc import AsyncIterator, Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path

from .errors import CLINotFoundError, NoSetupsError, UserError, VerifyError, unknown_name
from .harnesses import Harness, HarnessResult, HarnessTask, default_harnesses
from .harnesses.base import MODEL_ID
from .router import FailureClass, Pick, Router, Setup
from .types import AUTO, Message, Prefer, ResultMessage, RunOptions, SystemMessage

STATE_ENV = "MOYAI_SDK_STATE"
DEFAULT_STATE = Path("~/.moyai/sdk/router.json")
UNKEYED = "(no task_key)"  # where verified runs with no task_key are recorded; they only move global records
COST_PREFERRED_WEIGHT = 0.05  # pass-rate points one USD is worth under prefer="cost"


def open_router(state: str | os.PathLike[str] | None = None) -> Router:
    """The router file for this state path, created and seeded with the Terminal-Bench leaderboard on first use."""
    path = Path(state or os.environ.get(STATE_ENV) or DEFAULT_STATE).expanduser()
    path.parent.mkdir(parents=True, exist_ok=True)
    return Router.open(path)


@dataclass(frozen=True)
class Plan:
    """What a run would launch, and what was left out and why."""

    pick: Pick
    harness: Harness
    model_id: str
    skipped: dict[str, str]  # harness name -> why it cannot run here

    @property
    def setup(self) -> Setup:
        return self.pick.setup


def plan(options: RunOptions, router: Router) -> Plan:
    """Pick the setup for a run from the setups that can actually launch under these options."""
    harnesses = list(default_harnesses() if options.harnesses is None else options.harnesses)
    reasons = {harness.name: harness.unavailable_reason() for harness in harnesses}
    skipped = {name: reason for name, reason in reasons.items() if reason is not None}
    usable = {harness.name: harness for harness in harnesses if harness.name not in skipped}
    if options.harness is not None and options.harness not in reasons:
        raise unknown_name("harness", options.harness, reasons)
    if options.resume and options.harness is None:
        raise UserError("resume= continues a session inside one harness, so pass harness= as well.")
    if not usable or options.harness in skipped:
        listed = "; ".join(f"{name}: {reason}" for name, reason in skipped.items()) or "none were given"
        raise CLINotFoundError(f"No harness can run here. {listed}.")
    _add_harness_setups(router, usable.values())
    pool = _pool(options, router, usable)
    weight = COST_PREFERRED_WEIGHT if Prefer.parse(options.prefer) is Prefer.COST else None
    pick = router.pick(options.task_key, pool=[setup.name for setup in pool], cost_weight=weight)
    harness = usable[pick.setup.harness or ""]
    return Plan(pick, harness, harness.model_id(pick.setup) or "", skipped)


def _add_harness_setups(router: Router, harnesses: Iterable[Harness]) -> None:
    known = {setup.harness for setup in router.setups.values()}
    new = [setup for harness in harnesses if harness.name not in known for setup in harness.setups]
    if new:
        router.update(lambda table: [table.add_setup(setup) for setup in new])


def _pool(options: RunOptions, router: Router, usable: dict[str, Harness]) -> list[Setup]:
    pinned = None if options.model in (None, AUTO) else options.model
    runnable = [
        setup
        for setup in router.setups.values()
        if setup.harness in usable
        and usable[setup.harness].model_id(setup) is not None
        and options.harness in (None, setup.harness)
        and options.effort in (None, setup.effort)
    ]
    if pinned is not None:
        matching = [setup for setup in runnable if _is_model(pinned, setup, usable[setup.harness or ""])]
        if not matching:
            return [_pinned_setup(options, pinned, router, runnable)]
        runnable = matching
    if options.models is not None:
        allowed = list(options.models)
        runnable = [s for s in runnable if any(_is_model(name, s, usable[s.harness or ""]) for name in allowed)]
    budget = options.max_budget_usd
    if budget is None:
        return _some(runnable, options, usable)
    costs = {setup.name: router.expected_cost(setup.name) for setup in _some(runnable, options, usable)}
    known = [cost for cost in costs.values() if cost is not None]
    pool = [setup for setup in runnable if (cost := costs[setup.name]) is not None and cost <= budget]
    if pool:
        return pool
    cheapest = f"the cheapest costs ${min(known):.2f} a run" if known else "none of them has a known cost"
    raise NoSetupsError(
        f"No setup is expected to cost at most ${budget:.2f}; {cheapest}. Raise max_budget_usd, "
        "or give setups a cost= so the budget can be checked."
    )


def _some(runnable: list[Setup], options: RunOptions, usable: dict[str, Harness]) -> list[Setup]:
    if runnable:
        return runnable
    raise NoSetupsError(
        f"No setup matches harness={options.harness!r}, effort={options.effort!r}, models={options.models!r} "
        f"among the harnesses that can run here ({', '.join(usable)}). Loosen one of them."
    )


def _is_model(name: str, setup: Setup, harness: Harness) -> bool:
    return name.casefold() in ((setup.model or "").casefold(), (harness.model_id(setup) or "").casefold())


def _pinned_setup(options: RunOptions, model: str, router: Router, runnable: Sequence[Setup]) -> Setup:
    """A pinned model with no setup yet: register one when the harness is pinned too, else say what is known."""
    if options.harness is None:
        raise unknown_name("model", model, {setup.model or "" for setup in runnable})
    effort = f" ({options.effort})" if options.effort else ""
    name = f"{options.harness} + {model}{effort}"
    if name in router.setups:
        return router.setups[name]
    setup = Setup(name, harness=options.harness, model=model, effort=options.effort, meta={MODEL_ID: model})
    router.update(lambda table: table.add_setup(setup))
    return setup


async def run(
    prompt: str, options: RunOptions, router: Router, system_prompt: str | None = None
) -> AsyncIterator[Message]:
    """One pick, one run. Yields an init SystemMessage, the harness's messages, then the ResultMessage."""
    planned = plan(options, router)
    setup, harness = planned.setup, planned.harness
    task_key = options.task_key or UNKEYED
    yield SystemMessage(
        "init",
        {
            "harness": harness.name,
            "model": planned.model_id,
            "effort": setup.effort,
            "setup": setup.name,
            "reason": planned.pick.reason,
            "skipped_harnesses": planned.skipped,
            "cwd": os.fspath(options.cwd or os.getcwd()),
        },
    )
    started = time.monotonic()
    outcome: HarnessResult | None = None
    try:
        async for event in harness.run(HarnessTask(prompt, setup, planned.model_id, options, system_prompt)):
            if isinstance(event, HarnessResult):
                outcome = event
            else:
                yield event
        if outcome is None:
            raise UserError(f"Harness {harness.name!r} finished without yielding a HarnessResult.")
    except Exception:
        router.record(task_key, setup, False, failure=FailureClass.INFRA)
        raise
    seconds = time.monotonic() - started

    def record(passed: bool) -> None:
        router.record(task_key, setup, passed, cost=outcome.total_cost_usd, minutes=seconds / 60)

    result = ResultMessage(
        subtype=outcome.subtype,
        duration_ms=round(seconds * 1000),
        duration_api_ms=outcome.duration_api_ms,
        is_error=outcome.is_error,
        num_turns=outcome.num_turns,
        session_id=outcome.session_id,
        stop_reason=outcome.stop_reason,
        total_cost_usd=outcome.total_cost_usd,
        usage=outcome.usage,
        result=outcome.result,
        harness=harness.name,
        model=outcome.model or planned.model_id,
        effort=setup.effort,
        setup=setup.name,
        reason=planned.pick.reason,
        _record=record,
    )
    if options.verify is not None:
        try:
            passed = await _verify(options, result)
        except Exception:
            router.record(task_key, setup, False, failure=FailureClass.VERIFIER_CRASHED)
            raise
        result.mark(passed=passed)
    yield result


async def _verify(options: RunOptions, result: ResultMessage) -> bool:
    verify = options.verify
    if isinstance(verify, str):
        try:
            process = await asyncio.create_subprocess_shell(
                verify,
                cwd=options.cwd,
                env={**os.environ, **options.env},
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
        except OSError as error:
            raise VerifyError(f"Could not start the verify command {verify!r}: {error}") from error
        return await process.wait() == 0
    assert verify is not None
    verdict = verify(result)
    return bool(await verdict if inspect.isawaitable(verdict) else verdict)

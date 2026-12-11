"""Harbor-style adapter: turn a picked Setup into agent + model + effort, and a Harbor trial result into record().

Harbor's flags and result schema change between versions, so nothing here imports Harbor: the agent and
model ids come from maps you own, and the command is returned as an argv list for you to run or adjust.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from ..errors import UnknownNameError, UserError
from .failures import FailureClass, classify_exception
from .models import Setup
from .pricing import Price
from .router import Router

# leaderboard harness name -> Harbor agent name
DEFAULT_AGENTS = {
    "claude code": "claude-code",
    "codex": "codex",
    "antigravity cli": "antigravity-cli",
    "mini-swe-agent": "mini-swe-agent",
    "opencode": "opencode",
}

# Harbor trial fields for input (cached included), cached input and output tokens
TOKEN_KEYS = ("n_input_tokens", "n_cache_tokens", "n_output_tokens")


@dataclass
class HarborJob:
    agent: str
    model: str
    effort: str | None = None
    agent_kwargs: dict[str, str] = field(default_factory=dict)

    def argv(
        self,
        dataset: str | None = None,
        task: str | None = None,
        extra: list[str] | None = None,
        *,
        path: str | os.PathLike[str] | None = None,
    ) -> list[str]:
        """`harbor run` command line for one task.

        Pass dataset and task for a registry dataset, or path for a local checkout: a task directory, or a
        dataset directory together with task to run one task from it.
        """
        if (dataset is None) == (path is None):
            raise UserError("Pass either dataset= with task=, or path= for a local task checkout, not both.")
        if dataset is not None and task is None:
            raise UserError("dataset= needs task=, the name of the task to run from it.")
        source = ["--dataset", dataset] if dataset is not None else ["--path", os.fspath(path or "")]
        cmd = ["harbor", "run", *source, *(["--task-name", task] if task else [])]
        cmd += ["--agent", self.agent, "--model", self.model]
        for key, value in self.agent_kwargs.items():
            cmd += ["--agent-kwarg", f"{key}={value}"]
        return cmd + list(extra or [])


class HarborAdapter:
    def __init__(
        self,
        router: Router,
        models: Mapping[str, str],
        agents: Mapping[str, str] | None = None,
        effort_kwarg: str = "reasoning_effort",
        prices: Mapping[str, Price] | None = None,
    ) -> None:
        """models: Setup.model (display name) -> provider model id, e.g. {"Opus 5.5": "anthropic/claude-opus-5-5"}.

        prices: setup name -> token prices, used when Harbor reports no cost_usd for a trial (it does this when
        it cannot resolve the model id, e.g. Fireworks-hosted models).
        """
        self.router = router
        self.models = dict(models)
        self.agents = {**DEFAULT_AGENTS, **{k.lower(): v for k, v in (agents or {}).items()}}
        self.effort_kwarg = effort_kwarg
        self.prices = dict(prices or {})

    def routable(self) -> list[str]:
        """Setups this adapter can actually launch; pass as pool= to pick()."""
        return [
            s.name
            for s in self.router.setups.values()
            if (s.harness or "").lower() in self.agents and s.model in self.models
        ]

    def job(self, setup: Setup) -> HarborJob:
        agent = self.agents.get((setup.harness or "").lower())
        model = self.models.get(setup.model or "")
        if agent is None or model is None:
            raise UnknownNameError(
                f"No Harbor mapping for setup {setup.name!r} (harness={setup.harness}, model={setup.model}). "
                "Add the model to models= or the harness to agents=."
            )
        effort = setup.effort if setup.effort not in (None, "none") else None
        return HarborJob(agent, model, effort, {self.effort_kwarg: effort} if effort else {})

    def pick_job(self, task: str, task_meta: Mapping[str, Any] | None = None) -> tuple[Setup, HarborJob, str]:
        pick = self.router.pick(task, task_meta, pool=self.routable())
        return pick.setup, self.job(pick.setup), pick.reason

    def record_trial(self, task: str, setup: Setup, trial: Mapping[str, Any]) -> None:
        """Record a Harbor trial result: reward, optional exception, cost_usd or token counts, minutes.

        A trial that finished with no exception and a reward of 0 is a failed trial (VERIFIER_FAILED) and counts
        against the setup. Only an exception of an infra class, or a trial with no reward at all, is left uncounted.
        """
        reward = trial.get("reward")
        passed = bool(reward and reward > 0)  # leaderboard scoring: reward > 0
        self.router.record(
            task,
            setup,
            passed,
            cost=self.trial_cost(setup, trial),
            minutes=trial.get("minutes"),
            failure=None if passed else _failure(reward, trial.get("exception") or trial.get("exception_type")),
        )

    def trial_cost(self, setup: Setup, trial: Mapping[str, Any]) -> float | None:
        """Harbor's cost_usd, else tokens times this setup's price, else None: unknown, never 0."""
        reported = trial.get("cost_usd")
        price = self.prices.get(setup.name)
        tokens = [trial.get(key) for key in TOKEN_KEYS]
        if reported is not None or price is None or all(count is None for count in tokens):
            return reported
        return price.cost(*(count or 0 for count in tokens))


def _failure(reward: float | None, exception: str | None) -> FailureClass:
    if exception:
        return classify_exception(exception) or FailureClass.AGENT_ERROR
    return FailureClass.VERIFIER_CRASHED if reward is None else FailureClass.VERIFIER_FAILED

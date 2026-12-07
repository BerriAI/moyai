"""Harbor-style adapter: turn a picked Setup into agent + model + effort, and a Harbor trial result into record().

Harbor's flags and result schema change between versions, so nothing here imports Harbor: the agent and
model ids come from maps you own, and the command is returned as an argv list for you to run or adjust.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from ..errors import UnknownNameError
from .failures import classify_exception
from .models import Setup
from .router import Router

# leaderboard harness name -> Harbor agent name
DEFAULT_AGENTS = {
    "claude code": "claude-code",
    "codex": "codex",
    "antigravity cli": "antigravity-cli",
    "mini-swe-agent": "mini-swe-agent",
    "opencode": "opencode",
}


@dataclass
class HarborJob:
    agent: str
    model: str
    effort: str | None = None
    agent_kwargs: dict[str, str] = field(default_factory=dict)

    def argv(self, dataset: str, task: str, extra: list[str] | None = None) -> list[str]:
        """`harbor run` command line for one task."""
        cmd = ["harbor", "run", "--dataset", dataset, "--task-name", task, "--agent", self.agent, "--model", self.model]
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
    ) -> None:
        """models: Setup.model (display name) -> provider model id, e.g. {"Opus 5.5": "anthropic/claude-opus-5-5"}."""
        self.router = router
        self.models = dict(models)
        self.agents = {**DEFAULT_AGENTS, **{k.lower(): v for k, v in (agents or {}).items()}}
        self.effort_kwarg = effort_kwarg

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
        """trial: a Harbor trial result as a dict with reward, optional exception, cost_usd, minutes."""
        reward = trial.get("reward")
        exception = trial.get("exception") or trial.get("exception_type")
        passed = bool(reward and reward > 0)  # leaderboard scoring: reward > 0
        self.router.record(
            task,
            setup,
            passed,
            cost=trial.get("cost_usd"),
            minutes=trial.get("minutes"),
            failure=None if passed else classify_exception(exception),
        )

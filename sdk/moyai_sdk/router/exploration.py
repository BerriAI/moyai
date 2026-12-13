"""Optional exploration so the router keeps learning in production. Off unless passed to Router."""

from __future__ import annotations

import math
import random
from enum import Enum

from ..errors import unknown_name
from .estimator import Estimate


class ExplorationPolicy(Enum):
    UCB = "ucb"  # rank by mean + width * posterior sd
    THOMPSON = "thompson"  # rank by a posterior sample

    @classmethod
    def parse(cls, text: str) -> ExplorationPolicy:
        try:
            return cls(text.strip().lower())
        except ValueError:
            raise unknown_name("exploration policy", text, (member.value for member in cls)) from None


class Exploration:
    def __init__(
        self, policy: ExplorationPolicy = ExplorationPolicy.UCB, width: float = 1.0, seed: int | None = None
    ) -> None:
        self.policy = policy
        self.width = width
        self.rng = random.Random(seed)

    def value(self, est: Estimate) -> float:
        """The pass-rate value to rank on instead of the posterior mean."""
        a, b = max(est.alpha, 1e-6), max(est.beta, 1e-6)
        if self.policy is ExplorationPolicy.THOMPSON:
            return self.rng.betavariate(a, b)
        return est.mean + self.width * math.sqrt(a * b / ((a + b) ** 2 * (a + b + 1)))

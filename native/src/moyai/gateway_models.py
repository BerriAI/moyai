"""The models a worker runs on its gateway: the enabled ones from the start, any other once a run names it."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from contextlib import suppress
from functools import lru_cache
from typing import Any

from pydantic_ai.durable_exec.temporal import TemporalDurability
from pydantic_ai.models import Model, ModelResolutionContext

from .contracts import RunScope


class GatewayModels(dict[str, Model]):
    """The enabled models, plus any other gateway model once a turn names it.

    Only the enabled ones are listed. Work that runs as someone signed in through the gateway may
    name any model LiteLLM lets them call, and that one is built when their turn asks for it.
    """

    def __init__(self, build: Callable[[str], Model], enabled: Iterable[str]) -> None:
        self.build = lru_cache(maxsize=256)(build)
        super().__init__((name, self.build(name)) for name in enabled)

    def __missing__(self, name: str) -> Model:
        return self.build(name)


class GatewayDurability(TemporalDurability[RunScope]):
    def __init__(self, *, models: Mapping[str, Model], **options: Any) -> None:
        super().__init__(models=models, **options)
        self.gateway_models = models

    async def resolve_model_id(self, ctx: ModelResolutionContext[RunScope], *, model_id: str) -> Model | None:
        # A model outside the enabled ones crosses into each model request by name. Register it where
        # a run first names it, so an agent that run hands a task to keeps the same instance.
        if model_id not in self._models_by_id:
            with suppress(KeyError):
                self._models_by_id[model_id] = self.gateway_models[model_id]
        return await super().resolve_model_id(ctx, model_id=model_id)

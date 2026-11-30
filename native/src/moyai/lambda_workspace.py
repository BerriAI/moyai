"""Pydantic workspace capability for AWS Lambda MicroVMs."""
from __future__ import annotations

import logging

from pydantic_ai import RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.workspaces import (
    WorkspaceBackend,
    WorkspaceRef,
    WorkspaceUnavailableError,
)

from .contracts import RunScope
from .lambda_control import LambdaControl
from .remote_workspace import RemoteBackend, RemoteProductComputer
from .settings import Settings

logger = logging.getLogger(__name__)
FILE_CHUNK_BYTES = 64 * 1024  # Base64 must remain below Linux's per-argument limit.

class LambdaSandbox(AbstractCapability[RunScope]):
    def __init__(self, settings: Settings):
        self.settings = settings

    def get_workspace(self, ctx: RunContext[RunScope], *, ref: WorkspaceRef | None) -> WorkspaceBackend | None:
        if ref is not None and ref.provider != "lambda":
            return None
        return LambdaBackend(self.settings, ref=ref, name=f"native:{ctx.deps.workspace_key}:{ctx.run_id}")

    async def destroy(self, ref: WorkspaceRef) -> None:
        if ref.provider != "lambda":
            raise ValueError("Expected a Lambda workspace")
        try:
            await (await LambdaControl(self.settings).get(ref.id)).terminate()
        except WorkspaceUnavailableError:
            pass


class WorkspaceProviders(AbstractCapability[RunScope]):
    """The configured default applies only to new workspaces; refs keep their provider."""
    def __init__(self, settings: Settings, modal: AbstractCapability[RunScope]):
        self.settings, self.modal = settings, modal
        self.lambda_sandbox = LambdaSandbox(settings)
        from .kubernetes_workspace import KubernetesSandbox
        self.kubernetes = KubernetesSandbox(settings)

    def get_workspace(self, ctx: RunContext[RunScope], *, ref: WorkspaceRef | None) -> WorkspaceBackend | None:
        provider = ref.provider if ref else self.settings.sandbox_provider
        selected = {"modal": self.modal, "lambda": self.lambda_sandbox, "kubernetes": self.kubernetes}.get(provider)
        if selected is None:
            raise ValueError("Unsupported workspace provider")
        return selected.get_workspace(ctx, ref=ref)


class LambdaBackend(RemoteBackend):
    def __init__(self, settings: Settings, *, ref: WorkspaceRef | None = None, name: str | None = None):
        super().__init__("lambda", LambdaControl(settings), ref=ref, name=name)


class LambdaProductComputer(RemoteProductComputer):
    provider = "lambda"

    def __init__(self, settings: Settings, identity: str):
        super().__init__(LambdaBackend(settings, ref=WorkspaceRef(provider="lambda", id=identity)), identity)

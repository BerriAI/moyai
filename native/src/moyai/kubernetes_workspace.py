"""Pydantic workspace capability for isolated Kubernetes computers."""
from pydantic_ai import RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.workspaces import WorkspaceBackend, WorkspaceRef, WorkspaceUnavailableError

from .contracts import RunScope
from .kubernetes_control import KubernetesControl
from .remote_workspace import RemoteBackend, RemoteProductComputer
from .settings import Settings


class KubernetesBackend(RemoteBackend):
    def __init__(self, settings: Settings, *, ref: WorkspaceRef | None = None, name: str | None = None):
        super().__init__("kubernetes", KubernetesControl(settings), ref=ref, name=name)


class KubernetesSandbox(AbstractCapability[RunScope]):
    def __init__(self, settings: Settings):
        self.settings = settings

    def get_workspace(self, ctx: RunContext[RunScope], *, ref: WorkspaceRef | None) -> WorkspaceBackend | None:
        if ref is not None and ref.provider != "kubernetes":
            return None
        return KubernetesBackend(self.settings, ref=ref, name=f"native:{ctx.deps.workspace_key}:{ctx.run_id}")

    async def destroy(self, ref: WorkspaceRef) -> None:
        if ref.provider != "kubernetes":
            raise ValueError("Expected a Kubernetes workspace")
        try:
            await (await KubernetesControl(self.settings).get(ref.id)).terminate()
        except WorkspaceUnavailableError:
            pass


class KubernetesProductComputer(RemoteProductComputer):
    provider = "kubernetes"

    def __init__(self, settings: Settings, identity: str):
        super().__init__(KubernetesBackend(settings, ref=WorkspaceRef(provider="kubernetes", id=identity)), identity)

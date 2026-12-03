"""Dynamic model resolution and per-request Gateway signing.

Resolution is deterministic and performs no IO. Only a safe alias crosses
Temporal. The broker resolves the original grant after its existing request
ledger admits the operation, then signs immediately before pinned HTTPS egress.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import httpx2 as httpx
from openai import AsyncOpenAI, DefaultAsyncHttpxClient
from pydantic_ai.capabilities import ResolveModelId
from pydantic_ai.exceptions import UserError
from pydantic_ai.models import Model, ModelResolutionContext
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.models.openai import OpenAIResponsesModel, OpenAIResponsesModelSettings
from pydantic_ai.profiles.openai import OpenAIModelProfile
from pydantic_ai.providers.litellm import LiteLLMProvider

from ..contracts import RunScope
from ..inference_usage import INFERENCE_ACTIVITY, InferenceUsageTransport
from .transport import GatewayTransport

if TYPE_CHECKING:
    from ..settings import Settings
    from .service import ConnectedService

UNSELECTED = "moyai-connected/unselected"


def require_alias(alias: str) -> None:
    if (
        not 1 <= len(alias) <= 200 or alias == UNSELECTED
        or any(ord(char) < 32 or ord(char) == 127 for char in alias)
    ):
        raise UserError("Select a model available to the current Gateway login.")


def _unselected(*args, **kwargs):
    raise UserError("Select a Gateway model before starting a conversation.")


class ConnectedModels:
    def __init__(self, settings: Settings):
        self.client = AsyncOpenAI(
            base_url=settings.gateway_url, api_key="moyai-broker-only",
            max_retries=0, timeout=float(settings.model_timeout_seconds),
            http_client=DefaultAsyncHttpxClient(
                transport=InferenceUsageTransport(require_admission=True),
                headers={"Accept-Encoding": "identity"}, follow_redirects=False, trust_env=False,
            ),
        )
        self.provider = LiteLLMProvider(openai_client=self.client)
        self.default: Model = FunctionModel(_unselected, model_name=UNSELECTED)
        self.capability = ResolveModelId[RunScope](self.resolve)

    def resolve(self, ctx: ModelResolutionContext[RunScope], alias: str) -> Model:
        require_alias(alias)
        if ctx.deps is None or ctx.deps.product_grant is None or ctx.deps.product_grant.connected is None:
            raise UserError("A connected model requires the original Gateway login.")
        return OpenAIResponsesModel(
            alias, provider=self.provider,
            settings=OpenAIResponsesModelSettings(openai_store=False),
            profile=OpenAIModelProfile(openai_supports_strict_tool_definition=False)
            if alias.startswith("bedrock/") else None,
        )

    async def close(self) -> None:
        await self.client.close()


class ConnectedInferenceTransport(httpx.AsyncBaseTransport):
    def __init__(self, service: ConnectedService):
        self.service = service
        self.transport = GatewayTransport(
            service.settings.gateway_connection_base_url,
            ca_bundle=service.settings.gateway_connection_ca_bundle,
            authorize=self.authorize,
        )

    async def authorize(self) -> None:
        activity = INFERENCE_ACTIVITY.get()
        if activity is None:
            raise PermissionError("Gateway dispatch requires an admitted model activity.")
        await self.service.runtime.database.authorize_scope(activity.scope)

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        activity = INFERENCE_ACTIVITY.get()
        if activity is None or activity.scope.product_grant is None:
            raise PermissionError("Gateway dispatch requires original product authority.")
        binding = activity.scope.product_grant.connected
        if binding is None:
            raise PermissionError("Gateway dispatch requires the original connected login.")
        repository = self.service.require_repository()
        token = await repository.access(binding)
        # This request is private to the admitted operation. Never mutate shared
        # client defaults or forward the worker's placeholder credential.
        request.headers.update(repository.protocol.resource_headers(request.method, str(request.url), token))
        response = await self.transport.handle_async_request(request)
        repository.protocol.resource_challenge(response)
        return response

    async def aclose(self) -> None:
        await self.transport.aclose()

"""SDK output seam for personal access; domain code owns consent and admission."""

from pydantic_ai import RunContext, ToolOutput
from pydantic_ai.capabilities import AbstractCapability, durable_operation
from pydantic_ai.exceptions import ModelRetry

from .bot_secret_changes import BotSecretChangeInput, BotSecretChanges
from .bot_secret_requests import BotSecretRequestInput, BotSecretRequests, eligible
from .bot_tool_results import BotToolRejection, bot_tool_result
from .contracts import RunScope


class BotSecretTools(AbstractCapability[RunScope]):
    id = "moyai_bot_secret_access"

    def __init__(self, requests: BotSecretRequests, changes: BotSecretChanges | None = None):
        self.requests, self.changes = requests, changes

        async def request_access(ctx: RunContext[RunScope], request: BotSecretRequestInput) -> str:
            """Request a personal capability for this bot and finish this SDK step.

            Never include secret values. Check the already granted credential
            inventory first. A shared bot asks the original requester to give
            their own matching secret; configuring the bot cannot authorize it.
            A creator-private bot can acquire one unambiguous matching creator
            secret automatically. The host proves privacy and records the grant.
            Both paths continue this request with fresh authority after current
            work settles. Do not repeat completed actions or ask for keys in chat.
            Commands still use credentials_request and credentials_run in the
            execution context required by the host.
            """
            result = await self.request(ctx.deps, ctx.run_id, request)
            if isinstance(result, BotToolRejection):
                raise ModelRetry(result.detail)
            return result

        self.output = ToolOutput(request_access, name="bot_secret_request_access", sequential=True)
        self.outputs = [self.output]
        if changes is not None:
            async def change_secret(ctx: RunContext[RunScope], request: BotSecretChangeInput) -> str:
                """Propose creating, replacing or removing this bot's own key.

                Never accept or include a value; use the host's secure form.
                This is distinct from granting a person's existing secret.
                A current configurer reviews the key, action and audience.
                A creator-private bot can remove its own key automatically
                after the host proves privacy. This output ends the current
                step; it never waits on a form or creates a managed child.
                """
                result = await self.change(ctx.deps, ctx.run_id, request)
                if isinstance(result, BotToolRejection):
                    raise ModelRetry(result.detail)
                return result

            self.outputs.append(ToolOutput(change_secret, name="bot_secret_change", sequential=True))

    async def prepare_output_tools(self, ctx, tool_defs):
        available = eligible(ctx.deps, ctx.run_id) and await self.available(ctx.deps, ctx.run_id)
        return [tool for tool in tool_defs if tool.name not in {"bot_secret_request_access", "bot_secret_change"} or available]

    @durable_operation("available")
    async def available(self, scope: RunScope, run_id: str | None) -> bool:
        return await self.requests.available(scope, run_id)

    @durable_operation("request")
    async def request(
        self, scope: RunScope, run_id: str | None, request: BotSecretRequestInput,
    ) -> str | BotToolRejection:
        return await bot_tool_result(
            self.requests.request(scope, run_id, request), permission_detail="Original requester access changed.",
        )

    @durable_operation("change")
    async def change(
        self, scope: RunScope, run_id: str | None, request: BotSecretChangeInput,
    ) -> str | BotToolRejection:
        if self.changes is None:
            return BotToolRejection(detail="The bot credential writer is unavailable.")
        return await bot_tool_result(
            self.changes.request(scope, run_id, request), permission_detail="Original requester access changed.",
        )

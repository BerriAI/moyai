"""Guest process entrypoint for an explicitly provisioned, isolated namespace.

The trusted launcher owns namespace provisioning, scoped credential delivery,
VM supervision and final acceptance. This process starts/rejoins one SDK
workflow using Temporal's ordinary duplicate-workflow protection.
"""

from __future__ import annotations

import argparse
import asyncio
import json
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

import httpx2 as httpx
from pydantic import BaseModel, ConfigDict, Field, SecretStr, model_validator
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from temporalio.client import Client
from temporalio.common import WorkflowIDReusePolicy
from temporalio.exceptions import WorkflowAlreadyStartedError
from temporalio.worker import Worker

from .guest_agent import GuestClient, GuestRunInput, configure_guest_agent, make_guest_agent
from .guest_contracts import GUEST_PROTOCOL
from .guest_workflow import GuestTurnWorkflow
from .temporal_identity import verify_namespace_id


class GuestWorkerConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True, frozen=True)

    protocol: int = GUEST_PROTOCOL
    broker_url: str
    execution_id: UUID
    broker_token: SecretStr
    temporal_address: str
    temporal_namespace: str
    temporal_namespace_id: UUID
    temporal_token: SecretStr
    temporal_tls: bool = True
    local_rehearsal: bool = False
    request: GuestRunInput
    timeout_seconds: int = Field(default=600, ge=10, le=840)

    @model_validator(mode="after")
    def scoped_configuration(self) -> GuestWorkerConfig:
        broker = urlsplit(self.broker_url)
        if self.protocol != GUEST_PROTOCOL or broker.username or broker.password or broker.query or broker.fragment:
            raise ValueError("Unsupported guest bootstrap configuration.")
        if self.temporal_namespace != f"moyai-guest-{self.execution_id}":
            raise ValueError("The guest requires its own provisioned namespace.")
        if self.local_rehearsal:
            address = self.temporal_address.rsplit(":", 1)[0]
            if address not in {"127.0.0.1", "localhost", "[::1]"} or broker.hostname not in {
                "127.0.0.1", "localhost", "::1",
            } or broker.scheme not in {"http", "https"}:
                raise ValueError("A local guest rehearsal requires loopback endpoints.")
        elif (
            not self.temporal_tls or not self.temporal_token.get_secret_value()
            or broker.scheme != "https" or not broker.hostname
        ):
            raise ValueError("Guest execution requires TLS and namespace-scoped Temporal credentials.")
        if len(self.broker_token.get_secret_value()) < 32:
            raise ValueError("Guest execution requires its scoped broker credential.")
        return self


async def run_guest(config: GuestWorkerConfig) -> str:
    async with httpx.AsyncClient(timeout=config.timeout_seconds, follow_redirects=False, trust_env=False) as http:
        broker = GuestClient(
            config.broker_url, str(config.execution_id), config.broker_token.get_secret_value(), client=http,
        )
        agent = make_guest_agent(broker)
        configure_guest_agent(agent)
        client = await Client.connect(
            config.temporal_address, namespace=config.temporal_namespace,
            api_key=config.temporal_token.get_secret_value() or None, tls=config.temporal_tls,
            plugins=[PydanticAIPlugin()],
        )
        await verify_namespace_id(client, config.temporal_namespace_id)
        GuestTurnWorkflow.__pydantic_ai_agents__ = [agent]
        workflow_id = f"guest/{config.execution_id}"
        async with Worker(
            client, task_queue="moyai-guest-v1", workflows=[GuestTurnWorkflow],
            max_concurrent_activities=16, max_cached_workflows=1,
        ):
            try:
                handle = await client.start_workflow(
                    GuestTurnWorkflow.run, config.request, id=workflow_id, task_queue="moyai-guest-v1",
                    id_reuse_policy=WorkflowIDReusePolicy.REJECT_DUPLICATE,
                )
            except WorkflowAlreadyStartedError:
                handle = client.get_workflow_handle_for(GuestTurnWorkflow.run, workflow_id)
            return await handle.result()


def main() -> None:
    parser = argparse.ArgumentParser(description="Run one scoped Moyai guest agent")
    parser.add_argument("bootstrap", type=Path, help="Private bootstrap file supplied by the trusted launcher")
    args = parser.parse_args()
    if args.bootstrap.stat().st_mode & 0o077:
        parser.exit(1, "Guest bootstrap files must be readable only by their owner.\n")
    config = GuestWorkerConfig.model_validate_json(args.bootstrap.read_bytes())
    if not config.local_rehearsal and not args.bootstrap.resolve().is_relative_to(Path("/run/moyai")):
        parser.exit(1, "Guest credentials must stay outside the checkpointed filesystem in /run/moyai.\n")
    result = asyncio.run(run_guest(config))
    print(json.dumps({"protocol": GUEST_PROTOCOL, "terminal_operation_id": result}))


if __name__ == "__main__":
    main()

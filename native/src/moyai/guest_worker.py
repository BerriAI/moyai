"""Guest process entrypoint for an explicitly provisioned, isolated namespace.

The trusted launcher owns namespace provisioning, scoped credential delivery,
VM supervision and final acceptance. This process starts/rejoins one SDK
workflow using Temporal's ordinary duplicate-workflow protection.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import ssl
import stat
from contextlib import suppress
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

import httpx2 as httpx
from pydantic import BaseModel, ConfigDict, Field, SecretStr, model_validator
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from temporalio.client import Client
from temporalio.common import WorkflowIDReusePolicy
from temporalio.exceptions import WorkflowAlreadyStartedError
from temporalio.service import TLSConfig
from temporalio.worker import Worker

from .guest_agent import (
    GuestClient,
    GuestInputActivities,
    GuestRunInput,
    configure_guest_agent,
    make_guest_agent,
)
from .guest_contracts import GUEST_PROTOCOL, GuestCompletion
from .guest_workflow import GuestTurnWorkflow
from .temporal_identity import verify_namespace_id


def valid_broker_url(url: str, *, loopback: bool = False) -> bool:
    try:
        broker = urlsplit(url)
        if (not broker.hostname or broker.username is not None or broker.password is not None
                or broker.query or broker.fragment or any(char.isspace() for char in url)):
            return False
        if loopback:
            return broker.hostname in {"127.0.0.1", "localhost", "::1"} and broker.scheme in {"http", "https"}
        return broker.scheme == "https"
    except ValueError:
        return False


def guest_tls(ca: str, *, enabled: bool = True) -> bool | TLSConfig:
    return TLSConfig(server_root_ca_cert=ca.encode()) if ca else enabled


class GuestWorkerConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True, frozen=True)

    protocol: int = GUEST_PROTOCOL
    broker_url: str
    broker_ca: str = ""
    execution_id: UUID
    incarnation: UUID
    broker_token: SecretStr
    temporal_address: str
    temporal_namespace: str
    temporal_namespace_id: UUID
    temporal_token: SecretStr
    temporal_tls: bool = True
    temporal_ca: str = ""
    local_rehearsal: bool = False
    request: GuestRunInput
    timeout_seconds: int = Field(default=600, ge=10, le=840)

    @model_validator(mode="after")
    def scoped_configuration(self) -> GuestWorkerConfig:
        if self.protocol != GUEST_PROTOCOL or not valid_broker_url(self.broker_url, loopback=self.local_rehearsal):
            raise ValueError("Unsupported guest bootstrap configuration.")
        if self.temporal_namespace != f"moyai-guest-{self.execution_id}":
            raise ValueError("The guest requires its own provisioned namespace.")
        if self.local_rehearsal:
            address = self.temporal_address.rsplit(":", 1)[0]
            if address not in {"127.0.0.1", "localhost", "[::1]"}:
                raise ValueError("A local guest rehearsal requires loopback endpoints.")
        elif (
            not self.temporal_tls or not self.temporal_token.get_secret_value()
        ):
            raise ValueError("Guest execution requires TLS and namespace-scoped Temporal credentials.")
        if len(self.broker_token.get_secret_value()) < 32:
            raise ValueError("Guest execution requires its scoped broker credential.")
        return self


    def private_payload(self) -> dict[str, Any]:
        """For the authenticated bootstrap transport and its /run file only."""
        value = self.model_dump(mode="json")
        value["broker_token"] = self.broker_token.get_secret_value()
        value["temporal_token"] = self.temporal_token.get_secret_value()
        return value

    def private_json(self) -> str:
        return json.dumps(self.private_payload())


def read_bootstrap(path: Path) -> GuestWorkerConfig:
    """Read a private file, or a supervisor-owned grant to the agent's group."""
    with path.open("rb") as handle:
        info = os.fstat(handle.fileno())
        private = not info.st_mode & 0o077
        supervisor_owned = (
            info.st_uid == 0 and info.st_gid == os.getegid()
            and stat.S_IMODE(info.st_mode) == 0o440
        )
        if not stat.S_ISREG(info.st_mode) or not (private or supervisor_owned):
            raise ValueError("Guest bootstrap files must be private to the agent.")
        return GuestWorkerConfig.model_validate_json(handle.read())


async def run_guest(config: GuestWorkerConfig, *, bootstrap: Path | None = None) -> str:
    verify = ssl.create_default_context(cadata=config.broker_ca) if config.broker_ca else True
    async with httpx.AsyncClient(timeout=config.timeout_seconds, follow_redirects=False, trust_env=False,
                                 verify=verify) as http:
        broker = GuestClient(
            config.broker_url, str(config.execution_id), config.broker_token.get_secret_value(), client=http,
        )
        agent = make_guest_agent(broker, profile=config.request.profile)
        configure_guest_agent(agent)
        client = await Client.connect(
            config.temporal_address, namespace=config.temporal_namespace,
            api_key=config.temporal_token.get_secret_value() or None,
            tls=guest_tls(config.temporal_ca, enabled=config.temporal_tls),
            plugins=[PydanticAIPlugin()],
        )
        await verify_namespace_id(client, config.temporal_namespace_id)
        async def refresh() -> None:
            while True:
                await asyncio.sleep(10)
                assert bootstrap is not None
                latest = read_bootstrap(bootstrap)
                excluded = {"broker_token", "temporal_token"}
                if latest.model_dump(exclude=excluded) != config.model_dump(exclude=excluded):
                    raise ValueError("Guest refresh changed its admitted execution.")
                broker.token = latest.broker_token.get_secret_value()
                client.api_key = latest.temporal_token.get_secret_value()

        renewal = asyncio.create_task(refresh()) if bootstrap is not None else None
        GuestTurnWorkflow.__pydantic_ai_agents__ = [agent]
        workflow_id = f"guest/{config.execution_id}"
        input_activities = GuestInputActivities(broker)
        try:
            async with Worker(
                client, task_queue="moyai-guest-v2", workflows=[GuestTurnWorkflow],
                activities=[input_activities.execute, input_activities.finish],
                max_concurrent_activities=16, max_cached_workflows=1,
            ):
                try:
                    handle = await client.start_workflow(
                        GuestTurnWorkflow.run, config.request, id=workflow_id, task_queue="moyai-guest-v2",
                        id_reuse_policy=WorkflowIDReusePolicy.REJECT_DUPLICATE,
                    )
                except WorkflowAlreadyStartedError:
                    handle = client.get_workflow_handle_for(GuestTurnWorkflow.run, workflow_id)
                result = asyncio.create_task(handle.result())
                try:
                    if renewal is not None:
                        done, _ = await asyncio.wait({result, renewal}, return_when=asyncio.FIRST_COMPLETED)
                        if renewal in done:
                            await renewal
                    return await result
                finally:
                    result.cancel()
                    with suppress(asyncio.CancelledError):
                        await result
        finally:
            if renewal is not None:
                renewal.cancel()
                with suppress(asyncio.CancelledError):
                    await renewal


def main() -> None:
    parser = argparse.ArgumentParser(description="Run one scoped Moyai guest agent")
    parser.add_argument("bootstrap", type=Path, help="Private bootstrap file supplied by the trusted launcher")
    args = parser.parse_args()
    config = read_bootstrap(args.bootstrap)
    if not config.local_rehearsal and not args.bootstrap.resolve().is_relative_to(Path("/run/moyai")):
        parser.exit(1, "Guest credentials must stay outside the checkpointed filesystem in /run/moyai.\n")
    result = asyncio.run(run_guest(config, bootstrap=args.bootstrap))
    print(GuestCompletion(protocol=GUEST_PROTOCOL, terminal_operation_id=UUID(result)).model_dump_json())


if __name__ == "__main__":
    main()

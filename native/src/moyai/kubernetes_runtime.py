"""Run co-located Kubernetes roles with the installer's state and activation guards."""
from __future__ import annotations

import asyncio
import os
import signal
import subprocess
import sys
import time
from pathlib import Path
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

PORTS = {"api": 8787, "coordinator": 8788, "broker": 8789, "worker": 8790}
DEPENDENCIES = {"api": ("coordinator",), "coordinator": (), "broker": ("coordinator",), "worker": ("broker",)}
MARKER = Path(os.environ.get("DATA_DIR", "/data")) / "ingress" / "ready"


def healthy(role: str) -> bool:
    from moyai.deployment_config import build_revision

    request = Request(
        f"http://127.0.0.1:{PORTS[role]}/health",
        headers={"Host": urlsplit(os.environ["MOYAI_PUBLIC_URL"]).netloc},
    )
    try:
        with urlopen(request, timeout=3) as response:
            return (
                response.status == 200
                and response.headers.get("X-Moyai-Core") == "pydantic-v1"
                and response.headers.get("X-Moyai-Role") == role
                and response.headers.get("X-Moyai-Build") == build_revision(os.environ)
                and bool(response.headers.get("X-Moyai-Owner"))
            )
    except (OSError, URLError):
        return False


def wait_for(roles: tuple[str, ...]) -> None:
    deadline = time.monotonic() + 900
    while not all(healthy(role) for role in roles):
        if time.monotonic() >= deadline:
            raise RuntimeError("Timed out waiting for Moyai role health.")
        time.sleep(2)


def close_ingress(*_args: object) -> None:
    MARKER.unlink(missing_ok=True)


def serve(role: str, *, separate_worker: bool = False) -> None:
    from moyai.deployment_config import InstallationError
    from moyai.installation_context import load_entrypoint_config
    from moyai.product_start import start_product

    close_ingress()
    try:
        config = load_entrypoint_config(dict(os.environ), operation="serve", role=role)
        if config.installation is None:
            raise InstallationError("Use the initialized split installation and its exact image revision.")
        if not separate_worker:
            wait_for(DEPENDENCIES[role])
        start_product(config, host="0.0.0.0", port=PORTS[role])
    finally:
        close_ingress()


async def join_replica(local_roles: tuple[str, ...] = tuple(PORTS)) -> None:
    """Maintain this pod's ingress marker using a read-only check of shared admission."""
    import psycopg
    from psycopg import sql

    from .deployment import ingress, installation_context, verify_identity
    from .deployment_config import InstallationError, configuration, read_state
    from .product_drain_models import ProductDrainState

    environment = dict(os.environ)
    state = read_state(environment)
    if state is None or state.get("activation_pending") is not False:
        raise InstallationError("An HA replica requires a completed installation.")
    values = configuration(environment, state)
    installation_context(values, state).require_operation("ready")
    await verify_identity(values, state)
    query = sql.SQL("SELECT paused FROM {} WHERE id = 1").format(
        sql.Identifier(values["MOYAI_NATIVE_SCHEMA"], ProductDrainState.__tablename__)
    )
    while True:
        try:
            async with await psycopg.AsyncConnection.connect(
                values["MOYAI_DATABASE_URL"], connect_timeout=5, autocommit=True,
            ) as connection:
                while True:
                    async with asyncio.timeout(5):
                        result = await connection.execute(query)
                        admitted = await result.fetchone() == (False,)
                    if admitted and all(healthy(role) for role in local_roles):
                        if not MARKER.exists():
                            ingress(environment, ready=True)
                    else:
                        close_ingress()
                    await asyncio.sleep(5)
        except (psycopg.OperationalError, TimeoutError):
            close_ingress()
            await asyncio.sleep(5)


def activate(*, replica: bool = False, separate_worker: bool = False) -> None:
    def stop(*_args: object) -> None:
        close_ingress()
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    close_ingress()
    if replica:
        # Checking the public Service here could select another broker, or
        # deadlock a cold start when every endpoint is waiting for admission.
        try:
            local_roles = tuple(role for role in PORTS if not (separate_worker and role == "worker"))
            asyncio.run(join_replica(local_roles))
        finally:
            close_ingress()
        return
    while True:
        wait_for(tuple(PORTS))
        result = subprocess.run([sys.executable, "-m", "moyai.deployment", "activate"], check=False)
        if result.returncode:
            close_ingress()
            raise RuntimeError("Moyai activation failed; inspect its persisted receipt and public broker route.")
        while all(healthy(role) for role in PORTS):
            time.sleep(5)
        close_ingress()


def main() -> None:
    command, *arguments = sys.argv[1:]
    separate_worker = arguments == ["--separate-worker"] and command in {"worker", "join-replica"}
    if separate_worker:
        arguments = []
    if command in {"prepare-replica", "join-replica"} and not arguments:
        from .deployment_config import InstallationError
        try:
            if command == "prepare-replica":
                from .kubernetes_fleet import prepare
                prepare(Path("/installation/installation.json"), replica=True)
            else:
                activate(replica=True, separate_worker=separate_worker)
        except InstallationError as error:
            raise SystemExit(str(error)) from None
        except Exception as error:  # noqa: BLE001 - settings and driver errors may contain credentials
            raise SystemExit(f"{type(error).__name__}: {command} failed.") from None
    elif command in PORTS and not arguments:
        serve(command, separate_worker=separate_worker)
    elif command == "activate" and not arguments:
        activate()
    elif command == "probe" and len(arguments) == 1 and arguments[0] in PORTS:
        raise SystemExit(0 if healthy(arguments[0]) else 1)
    elif command == "close-ingress" and not arguments:
        close_ingress()
    else:
        raise SystemExit("Expected a product role, prepare-replica, join-replica, activate, probe ROLE, or close-ingress.")


if __name__ == "__main__":
    main()

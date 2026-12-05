"""Run the whole product in one process for local development."""

from __future__ import annotations

import argparse
import asyncio
import os
from pathlib import Path

import uvicorn
from dotenv import load_dotenv
from temporalio.testing import WorkflowEnvironment

from .api import create_app
from .configuration_policy import ConfigurationPolicyError, validate_install_environment
from .deployment_config import InstallationError
from .installation_context import load_entrypoint_config
from .product_config import ProductConfigurationError
from .product_deployment import ProductDeploymentError, require_startable
from .product_start import _check_listener
from .runtime import Runtime
from .storage import encrypted_converter
from .temporal_identity import TemporalIdentityError
from .worker import make_worker


async def run(args: argparse.Namespace) -> None:
    # Modal's client reads process configuration; Pydantic settings alone does not
    # export values from .env. Existing deployment environment variables win.
    load_dotenv(override=False)
    environment = dict(os.environ)
    if args.data_dir:
        try:
            validate_install_environment(environment)
        except ConfigurationPolicyError as error:
            raise ProductConfigurationError(str(error)) from None
        # The explicit path selects both the receipt and runtime data. Validate
        # raw casing conflicts before replacing the environment's path.
        environment = {key: value for key, value in environment.items() if key.lower() != "data_dir"}
        environment["DATA_DIR"] = str(args.data_dir)
    configured = load_entrypoint_config(environment, operation="serve")
    if configured.expected_temporal_namespace_id is not None:
        raise ProductDeploymentError("An installed Temporal binding cannot use a replacement development server.")
    require_startable(configured)
    if not configured.local_rehearsal or configured.role != "standalone":
        raise ProductDeploymentError(
            "moyai dev runs every role in one process on local services: set MOYAI_PRODUCT_LOCAL_REHEARSAL=true "
            "and MOYAI_RUNTIME_ROLE=standalone. Use python -m moyai.product_start serve for a single role."
        )
    _check_listener(configured, args.host)
    settings = configured.native_settings()
    if args.data_dir:
        settings.data_dir = Path(args.data_dir)
    runtime = Runtime(settings, product_config=configured)
    # Runtime applies the explicit core key, queue and separate native data path.
    settings = runtime.settings
    await runtime.start()
    try:
        settings.validate_worker()
        settings.data_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        temporal = await WorkflowEnvironment.start_local(
            ip="127.0.0.1",
            namespace=settings.temporal_namespace,
            dev_server_database_filename=str(settings.data_dir.resolve() / "temporal.db"),
            plugins=runtime.temporal_plugins(),
            data_converter=encrypted_converter(runtime.security, runtime.objects),
        )
        async with temporal:
            runtime.client = temporal.client
            async with make_worker(runtime):
                await uvicorn.Server(uvicorn.Config(
                    create_app(runtime), host=args.host, port=args.port,
                    log_level="info", access_log=False,
                )).serve()
    finally:
        await runtime.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Moyai on Pydantic AI Harness")
    parser.add_argument("--data-dir", help="Private application data directory")
    commands = parser.add_subparsers(dest="command", required=True)
    server = commands.add_parser("dev")
    server.add_argument("--host", default="127.0.0.1")
    server.add_argument("--port", default=8796, type=int)
    try:
        asyncio.run(run(parser.parse_args()))
    except (ProductConfigurationError, ProductDeploymentError, InstallationError, TemporalIdentityError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()

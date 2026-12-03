"""Selected native entrypoint; never imports app.main or a legacy executor."""

from __future__ import annotations

import argparse
import asyncio
import ipaddress
import json
import os
import signal
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path
from typing import TYPE_CHECKING

from .product_config import ProductConfig, ProductConfigurationError
from .product_deployment import (
    ProductDeploymentError,
    check_runtime_dependencies,
    require_startable,
    verify_product_schema,
)

if TYPE_CHECKING:
    from fastapi import FastAPI

    from .runtime import Runtime
    from .settings import Settings


def _settings(config: ProductConfig) -> Settings:
    return config.native_settings()


def _runtime(config: ProductConfig) -> Runtime:
    from .runtime import Runtime
    return Runtime(_settings(config), product_config=config)


def _check_listener(config: ProductConfig, host: str) -> None:
    if not config.local_rehearsal:
        return
    try:
        allowed = host == "localhost" or ipaddress.ip_address(host).is_loopback
    except ValueError:
        allowed = False
    if not allowed:
        raise ProductDeploymentError("Local product rehearsal must bind a loopback listener.")


async def verify_installation_identity(config: ProductConfig) -> None:
    """Check the binding without constructing a Runtime or starting resources."""
    from temporalio.client import Client
    from temporalio.service import RPCError

    from .temporal_identity import TemporalIdentityError, verify_namespace_id

    identity = config.expected_temporal_namespace_id
    if identity is None:
        return
    settings = _settings(config)
    timeout = (
        config.legacy_settings().temporal_startup_timeout_seconds
        if config.product_mode == "existing" else 60
    )
    try:
        async with asyncio.timeout(timeout):
            client = await Client.connect(
                settings.temporal_address, namespace=settings.temporal_namespace,
                tls=settings.temporal_tls, api_key=settings.temporal_api_key.get_secret_value() or None,
            )
            await verify_namespace_id(client, identity)
    except TemporalIdentityError:
        raise
    except (TimeoutError, OSError, RuntimeError, RPCError):
        raise TemporalIdentityError("Cannot connect to verify the installed Temporal namespace.") from None


def create_application(
    config: ProductConfig, *, host: str = "127.0.0.1", control_socket: Path | None = None,
) -> FastAPI:
    """Return the real native API, with the selected lifecycle and role flags."""
    plan = require_startable(config)  # Must precede constructing any resources.
    _check_listener(config, host)
    if not plan.serve_api:
        raise ProductDeploymentError("This role does not own an API listener.")
    check_runtime_dependencies()
    from .api import create_app
    from .product_lifecycle import ProductRoleLifecycle, ProductRoleMiddleware
    from .worker import make_worker

    runtime = _runtime(config)
    lifecycle = (
        ProductRoleLifecycle(runtime)
        if config.product_mode == "existing" and config.role != "standalone" else None
    )
    app = create_app(runtime, run_dispatcher=plan.run_dispatcher and lifecycle is None)
    app.state.product_lifecycle = lifecycle
    if lifecycle is not None:
        from starlette.middleware import Middleware
        # Public-path normalization must precede role ownership and Access checks.
        app.user_middleware.insert(1, Middleware(ProductRoleMiddleware, lifecycle=lifecycle))
    original_lifespan = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        try:
            if config.product_mode == "existing":
                await asyncio.to_thread(verify_product_schema, config)
            await runtime.start()
            async with AsyncExitStack() as stack:
                if lifecycle is not None:
                    if control_socket is not None:
                        from .product_role_control import RoleControl
                        await stack.enter_async_context(RoleControl(control_socket, lifecycle.quiescence))
                    # Bind/validate the optional socket before polling workers
                    # or coordinator tasks can accept work. Keep control alive
                    # until the role's final ownership-preserving drain ends.
                    await stack.enter_async_context(lifecycle.lifespan())
                elif control_socket is not None:
                    raise ProductConfigurationError("Role control requires a distributed product role.")
                elif plan.run_worker:
                    runtime.settings.validate_worker(
                        brokered=bool(runtime.product_inference and runtime.product_inference.remote),
                    )
                    await runtime.connect()
                    await stack.enter_async_context(make_worker(runtime))
                await stack.enter_async_context(original_lifespan(application))
                yield
        finally:
            await runtime.close()

    app.router.lifespan_context = lifespan
    return app


async def serve_worker(config: ProductConfig) -> None:
    plan = require_startable(config)
    if config.role != "worker" or not plan.run_worker:
        raise ProductDeploymentError("The worker entrypoint requires the worker role.")
    check_runtime_dependencies()
    from .product_lifecycle import ProductRoleLifecycle

    runtime = _runtime(config)
    lifecycle = ProductRoleLifecycle(runtime)
    stop = asyncio.Event()
    lifecycle.retire = stop.set
    loop = asyncio.get_running_loop()
    signals = (signal.SIGTERM, signal.SIGINT)
    try:
        for value in signals:
            loop.add_signal_handler(value, stop.set)
        await asyncio.to_thread(verify_product_schema, config)
        runtime.settings.validate_worker(
            brokered=bool(runtime.product_inference and runtime.product_inference.remote),
        )
        await runtime.start()
        async with lifecycle.lifespan():
            await stop.wait()
        if lifecycle.failed:
            raise ProductDeploymentError("Native worker ownership ended; restart the application process.")
    finally:
        for value in signals:
            loop.remove_signal_handler(value)
        await runtime.close()


async def prepare_native_schema(config: ProductConfig, *, apply: bool) -> dict[str, str]:
    """Explicit migration/verification; never starts a Runtime or an agent."""
    if config.product_mode != "existing" or not config.native_schema or not config.product_schema:
        raise ProductDeploymentError("Native schema commands require explicit existing-product schemas.")
    check_runtime_dependencies()
    await asyncio.to_thread(verify_product_schema, config)
    import asyncpg
    from sqlalchemy.exc import SQLAlchemyError

    from .continuations.product_continuation_schema import (
        install_source_continuation_fence,
        verify_source_continuation_fence,
    )
    from .postgres import create_engine
    from .product_schema import migrate_product_schema
    from .product_schema import verify_product_schema as verify_native_schema
    from .stores import NativeStores

    settings = _settings(config)
    engine = create_engine(settings.sqlalchemy_url, pool_pre_ping=True)
    stores = NativeStores(settings)
    try:
        if apply:
            revision = await migrate_product_schema(
                engine, schema=config.native_schema, source_schema=config.product_schema,
            )
            async with engine.begin() as connection:
                await install_source_continuation_fence(
                    connection, source_schema=config.product_schema, native_schema=config.native_schema,
                )
            # Public SDK operations provision its schema and write the reviewed
            # shape/version receipt. Ordinary startup only verifies that receipt.
            await stores.start(provision=True)
        else:
            await verify_native_schema(engine, schema=config.native_schema)
            await stores.start()
            revision = "verified"
        await verify_source_continuation_fence(
            engine, source_schema=config.product_schema, native_schema=config.native_schema,
        )
        return {
            "core": config.core_identity, "native_schema": config.native_schema,
            "app_schema": revision, "harness_schema": "provisioned" if apply else "verified",
            # Migration receipts do not assert role health or authorize resume.
            "deployment_readiness": "not_checked",
        }
    except (SQLAlchemyError, asyncpg.PostgresError, ValueError, RuntimeError):
        raise ProductDeploymentError(
            "Native schema operation failed; check the reviewed app and Harness migration receipts."
        ) from None
    finally:
        try:
            await stores.close()
        finally:
            await engine.dispose()


def start_product(
    config: ProductConfig, *, host: str = "127.0.0.1", port: int = 8787,
    control_socket: Path | None = None,
) -> None:
    """Start the already resolved configuration; never reconstruct it from env."""
    _ = config.expected_temporal_namespace_id
    if config.installation is not None:
        config.installation.require_operation("serve")
    plan = require_startable(config)
    check_runtime_dependencies()
    if plan.run_worker and not plan.serve_api:
        asyncio.run(serve_worker(config))
        return
    import uvicorn
    app = create_application(config, host=host, control_socket=control_socket)
    server = uvicorn.Server(uvicorn.Config(
        app, host=host, port=port, workers=1,
        proxy_headers=False, timeout_graceful_shutdown=_settings(config).http_shutdown_seconds,
        access_log=not _settings(config).connected_gateway,
    ))
    lifecycle = getattr(app.state, "product_lifecycle", None)
    if lifecycle is not None:
        lifecycle.retire = lambda: setattr(server, "should_exit", True)
    server.run()
    if lifecycle is not None and lifecycle.failed:
        raise SystemExit(1)


def main(argv: list[str] | None = None) -> None:
    from .deployment_config import InstallationError
    from .installation_context import load_entrypoint_config
    from .temporal_identity import TemporalIdentityError

    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    serve = commands.add_parser("serve")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8787)
    serve.add_argument("--control-socket", type=Path)
    commands.add_parser("check")
    commands.add_parser("validate")
    commands.add_parser("verify")
    provision = commands.add_parser("provision")
    provision.add_argument("--apply", action="store_true", required=True)
    args = parser.parse_args(argv)
    try:
        config = load_entrypoint_config(dict(os.environ), operation=args.command)
        if args.command in {"provision", "verify"}:
            asyncio.run(verify_installation_identity(config))
            print(json.dumps(asyncio.run(prepare_native_schema(config, apply=args.command == "provision"))))
            return
        require_startable(config)
        versions = check_runtime_dependencies()
        if args.command in {"check", "validate"}:
            if args.command == "check":
                asyncio.run(verify_installation_identity(config))
            # A binding check alone is not schema or service readiness.
            print(json.dumps({
                "core": config.core_identity, "mode": config.product_mode, "role": config.role,
                "configuration": "valid", "dependencies": versions, "readiness": "not_checked",
            }))
            return
        start_product(config, host=args.host, port=args.port, control_socket=args.control_socket)
    except (ProductConfigurationError, ProductDeploymentError, InstallationError, TemporalIdentityError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()

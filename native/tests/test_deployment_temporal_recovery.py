from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import threading
from contextlib import asynccontextmanager, contextmanager
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import psycopg
import pytest
from test_deployment_package import install_environment as install_fixture
from test_deployment_package import prepared
from test_deployment_recovery import NativeControl

from moyai import deployment, deployment_bootstrap, deployment_checkpoint, deployment_checks
from moyai.deployment_config import (
    InstallationError,
    configuration,
    read_private_bytes,
    read_state,
    state_path,
    write_private_bytes,
    write_private_json,
    write_state,
)
from moyai.product_drain import drain_request_fingerprint

install_environment = install_fixture
NAMESPACE = UUID("b4dc2642-cb58-4e49-8cc8-05baf7c7797a")
ASYNC_LOCKS = [deployment_bootstrap.installation_lock, deployment_bootstrap.stopped_runtime]


@pytest.mark.parametrize(("paused", "expected"), [
    (True, "2c91f52a7b0fc414aa325589f1e12f59883609aac68d9e60cb9954d0a684567b"),
    (False, "8c4e48360c8999d49afa58662c3ff0acf5f7e64f3df13da0731c6315eda09c63"),
])
def test_drain_fingerprint_preserves_existing_persisted_request_identity(paused, expected):
    # Golden values captured from the baseline ProductDrainService.request.
    command = {
        "expected_generation": 4, "request_key": "known-drain",
        "expected_worker": {
            "pid": 42, "backend_start": "2026-10-16T00:00:00+00:00",
            "source_policy": "a" * 64, "worker_policy": "b" * 64,
        },
        "native_schema": "moyai_n", "task_queue": "native-v1",
    }
    assert drain_request_fingerprint(command, paused=paused) == expected


def bound_source(environment):
    environment.update(MOYAI_INSTALL_TOPOLOGY="split", MOYAI_TEMPORAL_REQUIRE_IDENTITY="true")
    state, _ = prepared(environment)
    state.update(phase="initialized", activation_pending=False, temporal_namespace_id=str(NAMESPACE))
    write_state(environment, state)
    return state, configuration(environment, state, role="worker")


@pytest.mark.parametrize("identity", [
    None, "", False, 4, [], {}, "secret-not-a-uuid", "00000000-0000-0000-0000-000000000000",
    "B4DC2642-CB58-4E49-8CC8-05BAF7C7797A",
])
def test_present_invalid_identity_never_downgrades_to_legacy(install_environment, identity):
    state, _ = prepared(install_environment)
    state["temporal_namespace_id"] = identity
    write_state(install_environment, state)
    with pytest.raises(InstallationError, match="state is invalid") as failure:
        read_state(install_environment)
    assert "secret-not-a-uuid" not in str(failure.value)


def test_optional_binding_preserves_original_scope(install_environment):
    state, values = prepared(install_environment)
    write_state(install_environment, state)
    assert read_state(install_environment) == state
    state["temporal_namespace_id"] = str(NAMESPACE)
    write_state(install_environment, state)
    assert read_state(install_environment) == state
    assert configuration(install_environment, state)["MOYAI_INSTALL_SCOPE"] == values["MOYAI_INSTALL_SCOPE"]


def test_offline_maintenance_does_not_modify_unmounted_ingress(install_environment):
    directory = state_path(install_environment).parent / "ingress"
    deployment.ingress(install_environment, ready=False)
    assert not directory.exists()
    # Kubernetes leaves the underlying mountpoint owned by root. Closing ingress
    # should only remove a marker if present, never require chmod on this directory.
    directory.mkdir(mode=0o555)
    try:
        deployment.ingress(install_environment, ready=False)
        assert directory.stat().st_mode & 0o777 == 0o555
    finally:
        directory.chmod(0o755)


def test_receipt_discovery_matches_case_insensitive_data_directory(install_environment):
    state, _ = bound_source(install_environment)
    lower = {**install_environment, "data_dir": install_environment["DATA_DIR"]}
    del lower["DATA_DIR"]
    assert read_state(lower) == state
    assert configuration(lower, state)["DATA_DIR"] == install_environment["DATA_DIR"]
    with pytest.raises(InstallationError, match="case variants"):
        read_state({**lower, "DATA_DIR": "/different"})


async def test_initialize_temporal_binds_before_ddl_and_restart_keeps_binding(install_environment, monkeypatch):
    install_environment["MOYAI_INSTALL_TOPOLOGY"] = "split"
    events = []
    monkeypatch.setattr(deployment_bootstrap, "require_empty", lambda values: events.append("empty"))
    describe = AsyncMock(return_value=NAMESPACE)
    monkeypatch.setattr(deployment_checks, "describe_temporal_identity", describe)

    async def temporal(values, *, installation):
        assert installation.temporal_namespace_id == NAMESPACE
        events.append("verify")

    async def check(values, *, installation):
        assert installation.temporal_namespace_id == NAMESPACE
        events.append("preflight")
        return {}

    @asynccontextmanager
    async def scope(values, *, fresh, installation):
        assert fresh and read_state(install_environment)["temporal_namespace_id"] == str(NAMESPACE)
        assert events[-1] == "verify"
        events.append("ddl")
        yield {"product": "verified", "native": "verified"}
        assert read_state(install_environment)["phase"] == "initialized"
        events.append("release")

    monkeypatch.setattr(deployment_checks, "temporal", temporal)
    monkeypatch.setattr(deployment_checks, "check", check)
    monkeypatch.setattr(deployment_bootstrap, "provision_scope", scope)
    monkeypatch.setattr(deployment_bootstrap, "verify", AsyncMock(return_value={}))
    await deployment.dispatch(argparse.Namespace(command="initialize-temporal"), install_environment)
    source = read_state(install_environment)
    assert events == ["empty", "preflight", "verify", "ddl", "release"]
    await deployment.initialize(install_environment)
    assert read_state(install_environment) == source
    describe.assert_awaited_once()
    assert events[-2:] == ["verify", "preflight"]


async def test_missing_namespace_leaves_no_receipt_or_schema(install_environment, monkeypatch):
    install_environment["MOYAI_INSTALL_TOPOLOGY"] = "split"
    monkeypatch.setattr(deployment_bootstrap, "require_empty", lambda values: None)
    monkeypatch.setattr(deployment_checks, "describe_temporal_identity",
                        AsyncMock(side_effect=InstallationError("namespace unavailable")))
    check = AsyncMock()
    monkeypatch.setattr(deployment_checks, "check", check)
    with pytest.raises(InstallationError, match="namespace unavailable"):
        await deployment.initialize(install_environment, require_temporal_identity=True)
    assert read_state(install_environment) is None
    check.assert_not_awaited()


async def test_existing_unbound_installation_cannot_enroll(install_environment, monkeypatch):
    install_environment["MOYAI_INSTALL_TOPOLOGY"] = "split"
    state, _ = prepared(install_environment)
    state.update(phase="initialized", activation_pending=False)
    write_state(install_environment, state)
    describe = AsyncMock()
    monkeypatch.setattr(deployment_checks, "describe_temporal_identity", describe)
    with pytest.raises(InstallationError, match="recorded Temporal"):
        await deployment.initialize(install_environment, require_temporal_identity=True)
    assert read_state(install_environment) == state
    describe.assert_not_awaited()


async def test_bound_namespace_command_refuses_before_connect(install_environment, monkeypatch):
    bound_source(install_environment)
    install_environment.pop("MOYAI_TEMPORAL_REQUIRE_IDENTITY")
    install_environment["MOYAI_TEMPORAL_MODE"] = "bundled"
    connect = AsyncMock()
    monkeypatch.setattr(deployment_checks.Client, "connect", connect)
    with pytest.raises(InstallationError, match="cannot register"):
        await deployment.dispatch(argparse.Namespace(command="namespace"), install_environment)
    connect.assert_not_awaited()


async def test_binding_is_enforced_without_flag_before_activation(install_environment, monkeypatch):
    state, _ = bound_source(install_environment)
    install_environment.pop("MOYAI_TEMPORAL_REQUIRE_IDENTITY")
    deployment.ingress(install_environment, ready=True)
    monkeypatch.setattr(deployment_checks, "temporal", AsyncMock(side_effect=InstallationError("identity mismatch")))
    health = AsyncMock()
    monkeypatch.setattr(deployment, "health", health)
    with pytest.raises(InstallationError, match="identity mismatch"):
        await deployment.dispatch(argparse.Namespace(command="activate"), install_environment)
    health.assert_not_awaited()
    assert not (state_path(install_environment).parent / "ingress/ready").exists()
    assert read_state(install_environment) == state


async def frozen_checkpoint(environment, monkeypatch):
    source, values = bound_source(environment)
    native = NativeControl(values, paused=False, failure=None)
    native.status["counts"] = {"unsafe_turns": 0, "effects": 0, "requests": 0}
    monkeypatch.setattr(deployment, "control", native)
    monkeypatch.setattr(deployment, "health", AsyncMock())
    monkeypatch.setattr(deployment_checks, "temporal", AsyncMock())
    args = argparse.Namespace(command="begin-upgrade", revision="2" * 40, timeout=1)
    await deployment.dispatch(args, environment)
    drained = read_state(environment)
    native.status["request_fingerprint"] = drain_request_fingerprint(drained["upgrade"]["drain_command"], paused=True)
    native.status["workers"] = []
    directory = state_path(environment).parent / "checkpoint"
    before = state_path(environment).parent / drained["upgrade"]["before_image"]["path"]
    r0 = read_private_bytes(before)
    r1 = read_private_bytes(state_path(environment))
    write_private_bytes(directory / "r0.json", r0)
    write_private_bytes(directory / "r1.json", r1)
    release = {"image": "sha256:" + "a" * 64, "chart": "sha256:" + "b" * 64, "configuration": "config-v1"}
    manifest = {
        "version": 1, "operation": drained["upgrade"]["intent"],
        "source": {**release, "revision": source["revision"]},
        "target": {**release, "revision": "2" * 40},
        "r0": {"path": "r0.json", "sha256": hashlib.sha256(r0).hexdigest()},
        "r1": {"path": "r1.json", "sha256": hashlib.sha256(r1).hexdigest()},
        "data": {key: "frozen-version-1" for key in deployment_checkpoint.DataVersions.model_fields},
    }
    path = directory / "manifest.json"
    write_private_json(path, manifest)
    return source, drained, native, path


async def test_before_image_is_durable_before_journal_and_reused(install_environment, monkeypatch):
    state, values = bound_source(install_environment)
    native = NativeControl(values, paused=False, failure="before")
    monkeypatch.setattr(deployment, "control", native)
    monkeypatch.setattr(deployment, "health", AsyncMock())
    monkeypatch.setattr(deployment_checks, "temporal", AsyncMock())
    args = argparse.Namespace(command="begin-upgrade", revision="2" * 40, timeout=1)
    with pytest.raises(OSError):
        await deployment.dispatch(args, install_environment)
    pending = read_state(install_environment)
    assert deployment_checkpoint.verify_before_image(install_environment, pending) == state
    reference = deepcopy(pending["upgrade"]["before_image"])
    await deployment.dispatch(args, install_environment)
    assert read_state(install_environment)["upgrade"]["before_image"] == reference
    before = state_path(install_environment).parent / reference["path"]
    assert before.stat().st_mode & 0o777 == 0o600
    before.unlink()
    calls = len(native.calls)
    with pytest.raises(InstallationError, match="before-image"):
        await deployment.dispatch(args, install_environment)
    assert len(native.calls) == calls


@pytest.mark.parametrize("recipe", ["source", "target"])
async def test_checkpoint_verification_is_read_only_and_does_not_call_providers(
    install_environment, monkeypatch, recipe,
):
    source, drained, native, path = await frozen_checkpoint(install_environment, monkeypatch)
    write_state(install_environment, source if recipe == "source" else drained)
    before = read_private_bytes(state_path(install_environment))
    calls = []

    @asynccontextmanager
    async def stopped(values):
        calls.append("locked")
        yield
        calls.append("released")

    monkeypatch.setattr(deployment_bootstrap, "stopped_runtime", stopped)
    verify = AsyncMock(return_value={})
    monkeypatch.setattr(deployment_bootstrap, "verify", verify)
    check = AsyncMock(side_effect=AssertionError("provider check forbidden"))
    monkeypatch.setattr(deployment_checks, "check", check)
    result = await deployment.dispatch(argparse.Namespace(
        command="verify-checkpoint", manifest=path, recipe=recipe, require_temporal_identity=True,
    ), install_environment)
    assert result["checkpoint"] == "verified" and result["generation"] == native.status["generation"]
    assert calls == ["locked", "released"]
    assert read_private_bytes(state_path(install_environment)) == before
    check.assert_not_awaited()
    verify.assert_awaited_once()


@pytest.mark.parametrize("recipe", ["source", "target"])
async def test_checkpoint_uses_the_same_schema_operation_budget_as_provision(
    install_environment, monkeypatch, recipe,
):
    from app import schema_migrations

    from moyai import product_start

    source, drained, _native, path = await frozen_checkpoint(install_environment, monkeypatch)
    write_state(install_environment, source if recipe == "source" else drained)
    before = read_private_bytes(state_path(install_environment))
    deadlines = []
    timeout = asyncio.timeout

    def record_deadline(seconds):
        loop = asyncio.get_running_loop()
        started = loop.time()
        deadline = timeout(seconds)
        assert started + seconds <= deadline.when() <= loop.time() + seconds
        deadlines.append(seconds)
        return deadline

    @contextmanager
    def migration(*args, **kwargs):
        yield {"status": "ready"}

    @asynccontextmanager
    async def stopped(values):
        yield

    # A distinct budget proves both operations read the shared setting, rather
    # than coincidentally using the same literal. Neither deadline needs to elapse.
    assert deployment_bootstrap.SCHEMA_OPERATION_TIMEOUT_SECONDS == 300
    monkeypatch.setattr(deployment_bootstrap, "SCHEMA_OPERATION_TIMEOUT_SECONDS", 301)
    monkeypatch.setattr(asyncio, "timeout", record_deadline)
    monkeypatch.setattr(schema_migrations, "migration_scope", migration)
    monkeypatch.setattr(product_start, "prepare_native_schema", AsyncMock(return_value={}))
    values = configuration(install_environment, read_state(install_environment), role="worker")
    async with deployment_bootstrap.provision_scope(values, fresh=False):
        pass
    monkeypatch.setattr(deployment_bootstrap, "stopped_runtime", stopped)
    result = await deployment.dispatch(argparse.Namespace(
        command="verify-checkpoint", manifest=path, recipe=recipe, require_temporal_identity=True,
    ), install_environment)
    assert result["checkpoint"] == "verified"
    assert deadlines == [301, 301]
    assert read_private_bytes(state_path(install_environment)) == before


@pytest.mark.parametrize("failure", ["deadline", "operation-timeout", "cancelled"])
async def test_checkpoint_timeout_is_safe_and_releases_both_locks_without_admission(
    install_environment, monkeypatch, failure,
):
    _source, _drained, native, path = await frozen_checkpoint(install_environment, monkeypatch)
    before = read_private_bytes(state_path(install_environment))
    before_status = deepcopy(native.status)
    before_commands = deepcopy(native.calls)
    events = []
    deadlines = []
    timeout = asyncio.timeout

    def record_deadline(seconds):
        deadline = timeout(seconds)
        deadlines.append(deadline)
        return deadline

    @asynccontextmanager
    async def installer(values):
        events.append("installer")
        try:
            yield
        finally:
            events.append("installer-closed")

    @asynccontextmanager
    async def stopped(values):
        events.append("runtime")
        try:
            yield
        finally:
            events.append("runtime-closed")

    async def verify(*args, **kwargs):
        events.append("verify")
        if failure == "deadline":
            # Expire the real checkpoint timeout on the next event-loop turn.
            deadlines[0].reschedule(asyncio.get_running_loop().time())
            await asyncio.Event().wait()
        if failure == "operation-timeout":
            raise TimeoutError("private-timeout-details")
        raise asyncio.CancelledError

    monkeypatch.setattr(asyncio, "timeout", record_deadline)
    monkeypatch.setattr(deployment_bootstrap, "installation_lock", installer)
    monkeypatch.setattr(deployment_bootstrap, "stopped_runtime", stopped)
    monkeypatch.setattr(deployment_bootstrap, "verify", verify)
    check = AsyncMock(side_effect=AssertionError("provider check forbidden"))
    monkeypatch.setattr(deployment_checks, "check", check)
    expected = asyncio.CancelledError if failure == "cancelled" else InstallationError
    with pytest.raises(expected) as caught:
        await deployment.dispatch(argparse.Namespace(
            command="verify-checkpoint", manifest=path, recipe="target", require_temporal_identity=True,
        ), install_environment)
    if failure != "cancelled":
        assert "Checkpoint verification timed out" in str(caught.value)
        assert "keep the installation suspended" in str(caught.value)
        assert "private-timeout-details" not in str(caught.value)
        assert caught.value.__suppress_context__
    assert events == ["installer", "runtime", "verify", "runtime-closed", "installer-closed"]
    assert read_private_bytes(state_path(install_environment)) == before
    assert native.status == before_status and native.calls == before_commands
    assert not (state_path(install_environment).parent / "ingress/ready").exists()
    check.assert_not_awaited()


@pytest.mark.parametrize("fault", [
    "generation", "worker", "receipt", "image", "manifest", "schemas", "missing-count",
    "fingerprint", "missing-fingerprint", "worker-policy",
])
async def test_checkpoint_rejects_mixed_or_stale_recovery_set(install_environment, monkeypatch, fault):
    source, _drained, native, path = await frozen_checkpoint(install_environment, monkeypatch)
    write_state(install_environment, source)

    @asynccontextmanager
    async def stopped(values):
        yield

    monkeypatch.setattr(deployment_bootstrap, "stopped_runtime", stopped)
    monkeypatch.setattr(deployment_bootstrap, "verify", AsyncMock(return_value={}))
    if fault == "generation":
        native.status["generation"] += 1
    elif fault == "worker":
        native.status["workers"] = [{"pid": 42}]
    elif fault == "receipt":
        source["activation_pending"] = True
        write_state(install_environment, source)
    elif fault == "image":
        install_environment["MOYAI_BUILD_SHA"] = "2" * 40
    elif fault == "manifest":
        manifest = json.loads(path.read_bytes())
        del manifest["data"]["temporal_visibility"]
        write_private_json(path, manifest)
    elif fault == "missing-count":
        del native.status["counts"]["unsafe_turns"]
    elif fault == "fingerprint":
        native.status["request_fingerprint"] = "0" * 64
    elif fault == "missing-fingerprint":
        native.status.pop("request_fingerprint", None)
    elif fault == "worker-policy":
        manifest = json.loads(path.read_bytes())
        r1_path = path.parent / manifest["r1"]["path"]
        receipt = json.loads(r1_path.read_bytes())
        receipt["upgrade"]["drain_command"]["expected_worker"]["worker_policy"] = "c" * 64
        write_private_json(r1_path, receipt)
        manifest["r1"]["sha256"] = hashlib.sha256(r1_path.read_bytes()).hexdigest()
        write_private_json(path, manifest)
    else:
        monkeypatch.setattr(deployment_bootstrap, "verify",
                            AsyncMock(side_effect=InstallationError("source schema incompatible")))
    with pytest.raises(InstallationError):
        await deployment.dispatch(argparse.Namespace(
            command="verify-checkpoint", manifest=path, recipe="source",
        ), install_environment)


async def test_migration_lock_failure_does_not_mark_migrating(install_environment, monkeypatch):
    _, drained, native, _ = await frozen_checkpoint(install_environment, monkeypatch)
    install_environment["MOYAI_BUILD_SHA"] = "2" * 40

    @asynccontextmanager
    async def refused(*args, **kwargs):
        raise InstallationError("another runtime owner")
        yield  # pragma: no cover

    monkeypatch.setattr(deployment_bootstrap, "provision_scope", refused)
    with pytest.raises(InstallationError, match="another runtime owner"):
        await deployment.dispatch(argparse.Namespace(command="apply-upgrade"), install_environment)
    assert read_state(install_environment) == drained
    assert native.status["paused"]


async def test_cancelled_canonical_entry_finishes_writer_before_releasing_owner(install_environment, monkeypatch):
    from app import schema_migrations

    install_environment["MOYAI_INSTALL_TOPOLOGY"] = "split"
    _, values = prepared(install_environment)
    entered = threading.Event()
    release = threading.Event()
    events = []

    @contextmanager
    def migrate(settings, **kwargs):
        events.append("locked")
        entered.set()
        assert release.wait(5)
        try:
            events.append("writer-finished")
            yield {"status": "ready"}
        finally:
            events.append("unlocked")

    monkeypatch.setattr(schema_migrations, "migration_scope", migrate)

    async def run():
        async with deployment_bootstrap.provision_scope(values, fresh=False):
            pytest.fail("Cancelled migration must not advance to native preparation.")

    task = asyncio.create_task(run())
    await asyncio.to_thread(entered.wait, 5)
    task.cancel()
    await asyncio.sleep(0)
    assert not task.done() and events == ["locked"]
    task.cancel()
    await asyncio.sleep(0)
    assert not task.done() and events == ["locked"]
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert events == ["locked", "writer-finished", "unlocked"]


@pytest.mark.parametrize("phase", ["native", "receipt", "close"])
async def test_cancelled_provision_closes_canonical_scope(install_environment, monkeypatch, phase):
    from app import schema_migrations

    from moyai import product_start

    install_environment["MOYAI_INSTALL_TOPOLOGY"] = "split"
    _, values = prepared(install_environment)
    started = asyncio.Event()
    closing = threading.Event()
    release = threading.Event()
    events = []

    @contextmanager
    def migrate(settings, **kwargs):
        events.append("locked")
        try:
            yield {"status": "ready"}
        finally:
            if phase == "close":
                closing.set()
                assert release.wait(5)
            events.append("unlocked")

    async def native(*args, **kwargs):
        if phase == "native":
            started.set()
            await asyncio.Event().wait()
        return {"status": "ready"}

    monkeypatch.setattr(schema_migrations, "migration_scope", migrate)
    monkeypatch.setattr(product_start, "prepare_native_schema", native)

    async def run():
        async with deployment_bootstrap.provision_scope(values, fresh=False):
            if phase == "receipt":
                started.set()
                await asyncio.Event().wait()

    task = asyncio.create_task(run())
    if phase == "close":
        assert await asyncio.to_thread(closing.wait, 5)
    else:
        async with asyncio.timeout(5):
            await started.wait()
    task.cancel()
    if phase == "close":
        await asyncio.sleep(0)
        assert not task.done() and events == ["locked"]
        task.cancel()
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert events == ["locked", "unlocked"]


@pytest.mark.parametrize("lock", ASYNC_LOCKS)
@pytest.mark.parametrize("phase", ["acquire", "held"])
async def test_cancelled_async_lock_closes_connection(monkeypatch, lock, phase):
    started = asyncio.Event()
    cursor = SimpleNamespace(fetchone=AsyncMock(return_value=(True,)))

    async def execute(*args):
        if phase == "acquire":
            started.set()
            await asyncio.Event().wait()
        return cursor

    connection = SimpleNamespace(execute=execute, close=AsyncMock())
    monkeypatch.setattr(psycopg.AsyncConnection, "connect", AsyncMock(return_value=connection))
    values = {
        "MOYAI_DATABASE_URL": "unused",
        "MOYAI_DATABASE_SCHEMA": "source",
        "MOYAI_NATIVE_DATABASE_SCHEMA": "native",
    }

    async def run():
        async with lock(values):
            started.set()
            await asyncio.Event().wait()

    task = asyncio.create_task(run())
    async with asyncio.timeout(5):
        await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    connection.close.assert_awaited_once()


@pytest.mark.parametrize("lock", ASYNC_LOCKS)
async def test_refused_async_lock_closes_connection(monkeypatch, lock):
    cursor = SimpleNamespace(fetchone=AsyncMock(return_value=(False,)))
    connection = SimpleNamespace(execute=AsyncMock(return_value=cursor), close=AsyncMock())
    monkeypatch.setattr(psycopg.AsyncConnection, "connect", AsyncMock(return_value=connection))
    values = {
        "MOYAI_DATABASE_URL": "unused",
        "MOYAI_DATABASE_SCHEMA": "source",
        "MOYAI_NATIVE_DATABASE_SCHEMA": "native",
    }
    with pytest.raises(InstallationError):
        async with lock(values):
            pytest.fail("Busy owners must never be admitted.")
    connection.close.assert_awaited_once()


@pytest.mark.parametrize("lock", ASYNC_LOCKS)
async def test_real_async_lock_cancellation_releases_connection(monkeypatch, lock):
    dsn = os.environ.get("MOYAI_TEST_POSTGRES")
    if not dsn:
        pytest.skip("Set MOYAI_TEST_POSTGRES to a disposable local PostgreSQL database.")
    from app.database import RUNTIME_LOCK_CLASS

    schema = "h1_lock_" + uuid4().hex
    values = {
        "MOYAI_DATABASE_URL": dsn,
        "MOYAI_DATABASE_SCHEMA": schema,
        "MOYAI_NATIVE_DATABASE_SCHEMA": schema,
    }
    connections = []
    connect = psycopg.AsyncConnection.connect
    started = asyncio.Event()

    async def record_connection(*args, **kwargs):
        connection = await connect(*args, **kwargs)
        connections.append(connection)
        return connection

    monkeypatch.setattr(psycopg.AsyncConnection, "connect", record_connection)

    def can_join():
        with psycopg.connect(dsn, autocommit=True, connect_timeout=5) as connection:
            if lock is deployment_bootstrap.stopped_runtime:
                return connection.execute(
                    f"SELECT pg_try_advisory_lock_shared({RUNTIME_LOCK_CLASS},%s::regnamespace::oid::int)",
                    (schema,),
                ).fetchone()[0]
            return connection.execute(
                "SELECT pg_try_advisory_lock(hashtextextended(%s,0))", ("moyai-install:" + schema,),
            ).fetchone()[0]

    async def run():
        async with lock(values):
            started.set()
            await asyncio.Event().wait()

    with psycopg.connect(dsn, autocommit=True, connect_timeout=5) as connection:
        connection.execute(psycopg.sql.SQL("CREATE SCHEMA {}").format(psycopg.sql.Identifier(schema)))
    task = asyncio.create_task(run())
    try:
        async with asyncio.timeout(15):
            await started.wait()
        assert not await asyncio.to_thread(can_join)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert len(connections) == 1 and connections[0].closed
        assert await asyncio.to_thread(can_join)
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        with psycopg.connect(dsn, autocommit=True, connect_timeout=5) as connection:
            connection.execute(psycopg.sql.SQL("DROP SCHEMA {}").format(psycopg.sql.Identifier(schema)))


async def test_real_canonical_owner_excludes_runtime_through_native_and_receipt(install_environment, monkeypatch):
    """A real SQL lock test; provider/application E2E remains a separate gate."""
    dsn = os.environ.get("MOYAI_TEST_POSTGRES")
    if not dsn:
        pytest.skip("Set MOYAI_TEST_POSTGRES to a disposable local PostgreSQL database.")
    from app.database import RUNTIME_LOCK_CLASS

    from moyai import product_start

    install_environment.update(
        MOYAI_DATABASE_URL=dsn, MOYAI_INSTALL_TOPOLOGY="split", MOYAI_INSTALLATION_ID="h1" + uuid4().hex[:6],
    )
    state, values = prepared(install_environment)
    schema = values["MOYAI_DATABASE_SCHEMA"]

    def can_join():
        with psycopg.connect(dsn, autocommit=True, connect_timeout=5) as connection:
            return connection.execute(
                f"SELECT pg_try_advisory_lock_shared({RUNTIME_LOCK_CLASS},%s::regnamespace::oid::int)", (schema,),
            ).fetchone()[0]

    original = product_start.prepare_native_schema
    observations = []

    async def native(*args, **kwargs):
        observations.append(await asyncio.to_thread(can_join))
        result = await original(*args, **kwargs)
        observations.append(await asyncio.to_thread(can_join))
        return result

    monkeypatch.setattr(product_start, "prepare_native_schema", native)
    async with deployment_bootstrap.provision_scope(values, fresh=True) as schemas:
        observations.append(await asyncio.to_thread(can_join))
        state.update(phase="initialized", schemas=schemas)
        write_state(install_environment, state)
        observations.append(await asyncio.to_thread(can_join))
    assert observations == [False, False, False, False]
    assert await asyncio.to_thread(can_join)

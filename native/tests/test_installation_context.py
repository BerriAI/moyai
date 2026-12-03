from __future__ import annotations

import os
from dataclasses import FrozenInstanceError, replace
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from test_product_deployment import environment as product_environment

from moyai.deployment_config import InstallationError, configuration, new_state, write_state
from moyai.installation_context import InstallationContext, load_entrypoint_config
from moyai.product_config import ProductConfigurationError, load_product_config
from moyai.temporal_identity import TemporalIdentityError

environment = product_environment
REVISION = "a" * 40
TARGET = "b" * 40


def context(**changes):
    state = {
        "scope": "test-scope", "revision": REVISION, "phase": "initialized",
        "activation_pending": False, "temporal_namespace_id": str(uuid4()), **changes,
    }
    return InstallationContext.from_state(state, revision=REVISION)


def bound_config(environment, **changes):
    installation = context(**changes)
    return load_product_config(
        {**environment, "MOYAI_INSTALL_SCOPE": installation.scope, "MOYAI_BUILD_SHA": REVISION},
        installation=installation,
    )


def test_context_is_an_immutable_copy_of_receipt_authority():
    command = {"expected_generation": 1, "request_key": "original"}
    state = {
        "scope": "test-scope", "revision": REVISION, "phase": "initialized",
        "activation_pending": True, "activation_command": command,
    }
    installation = InstallationContext.from_state(state, revision=REVISION)
    command["request_key"] = "changed"
    installation.require_resume({"expected_generation": 1, "request_key": "original"})
    with pytest.raises(InstallationError, match="original persisted"):
        installation.require_resume(command)
    with pytest.raises(FrozenInstanceError):
        installation.phase = "failed"


def test_target_migration_and_role_start_have_distinct_phase_rules():
    installation = replace(context(), image_revision=TARGET, phase="upgrading", upgrade_phase="drained",
                           upgrade_source=REVISION, upgrade_target=TARGET)
    installation.require_operation("apply-upgrade")
    with pytest.raises(InstallationError):
        installation.require_operation("serve")
    installed = replace(installation, phase="initialized", revision=TARGET, upgrade_phase="awaiting_resume")
    installed.require_operation("serve")
    with pytest.raises(InstallationError):
        installed.require_operation("activate")
    with pytest.raises(InstallationError):
        installed.require_resume({})
    with pytest.raises(InstallationError):
        replace(installation, upgrade_phase="migrating").require_operation("apply-upgrade")


def test_recovery_uses_original_revision_and_status_pause_do_not_require_initialized():
    failed = replace(context(), phase="failed")
    failed.require_operation("recover-setup")
    failed.require_operation("status")
    failed.require_operation("pause")
    with pytest.raises(InstallationError):
        replace(failed, image_revision=TARGET).require_operation("recover-setup")


@pytest.mark.parametrize("journal", [
    {"source": REVISION, "target": TARGET}, {"phase": "unknown", "source": REVISION, "target": TARGET},
    {"phase": "resuming", "target": TARGET}, "malformed", {}, [], "", False, 0,
])
def test_malformed_upgrade_journal_cannot_be_downgraded_to_ordinary_resume(journal):
    with pytest.raises(InstallationError, match="journal is invalid"):
        context(upgrade=journal)


def test_upgrade_resume_must_match_original_command_and_ordinary_resume_remains_fenced():
    command = {"request_key": "original", "expected_generation": 3}
    installation = context(upgrade={
        "phase": "resuming", "source": TARGET, "target": REVISION, "resume_command": command,
    })
    installation.require_resume(command)
    with pytest.raises(InstallationError, match="original persisted"):
        installation.require_resume({**command, "expected_generation": 4})
    context().require_resume(command)


def test_configuration_is_pure_and_preserves_the_typed_context(environment, monkeypatch):
    import moyai.deployment_config as installed
    monkeypatch.setattr(installed, "read_state", Mock(side_effect=AssertionError("implicit receipt I/O")))
    configured = bound_config(environment)
    assert configured.installation is not None
    assert configured.expected_temporal_namespace_id == configured.installation.temporal_namespace_id
    with pytest.raises(ProductConfigurationError, match="does not match"):
        load_product_config(environment, installation=configured.installation)
    required = load_product_config({**environment, "MOYAI_TEMPORAL_REQUIRE_IDENTITY": "true"})
    with pytest.raises(ProductConfigurationError, match="requires a recorded"):
        _ = required.expected_temporal_namespace_id


def test_environment_cannot_supply_the_namespace_identity(environment):
    configured = load_product_config({
        **environment, "MOYAI_TEMPORAL_NAMESPACE_ID": str(uuid4()),
        "MOYAI_TEMPORAL_REQUIRE_IDENTITY": "true",
    })
    with pytest.raises(ProductConfigurationError, match="requires a recorded"):
        _ = configured.expected_temporal_namespace_id


async def test_native_configuration_uses_resolved_snapshot_not_ambient_inputs(environment, monkeypatch):
    from moyai.product_start import _settings
    from moyai.runtime import Runtime

    environment["WORKSPACE_PASSWORD"] = "synthetic-installed-password"
    configured = bound_config(environment)
    monkeypatch.setenv("TEMPORAL_ADDRESS", "wrong-ambient:7233")
    monkeypatch.setenv("WORKSPACE_PASSWORD", "wrong-ambient-secret")
    monkeypatch.setenv("TEMPORAL_API_KEY", "wrong-ambient-api-key")
    monkeypatch.setenv("LITELLM_API_KEY", "wrong-ambient-gateway-key")
    monkeypatch.setenv("ENCRYPTION_KEY", "wrong-ambient-encryption-key-of-sufficient-length")
    native = _settings(configured)
    assert native.temporal_address == environment["TEMPORAL_ADDRESS"]
    assert native.temporal_api_key.get_secret_value() == ""
    assert native.workspace_password.get_secret_value() == environment["WORKSPACE_PASSWORD"]
    assert native.gateway_key.get_secret_value() == environment["LITELLM_API_KEY"]
    assert "synthetic-installed-password" not in repr(configured)
    runtime = Runtime(native, product_config=configured)
    try:
        assert runtime.settings.temporal_address == environment["TEMPORAL_ADDRESS"]
        assert runtime.settings.gateway_key == native.gateway_key
        assert runtime.settings.encryption_key == native.encryption_key
    finally:
        await runtime.close()


@pytest.mark.parametrize("command", ["resume", "provision"])
@pytest.mark.parametrize("directory_key", ["DATA_DIR", "data_dir"])
def test_raw_bound_commands_cannot_ignore_a_receipt_when_flag_is_omitted(tmp_path, command, directory_key):
    environment = {
        directory_key: str(tmp_path), "MOYAI_INSTALLATION_ID": "test", "MOYAI_INSTALL_TOPOLOGY": "split",
        "MOYAI_BUILD_SHA": REVISION, "MOYAI_DATABASE_URL": "postgresql://synthetic:password@localhost/test",
        "OBJECT_STORAGE_BUCKET": "synthetic", "MOYAI_PUBLIC_URL": "https://example.test",
        "TEMPORAL_ADDRESS": "localhost:7233", "TEMPORAL_NAMESPACE": "test",
        "LITELLM_API_BASE": "https://example.test/v1", "LITELLM_API_KEY": "synthetic",
        "AGENT_MODEL": "synthetic", "MODAL_TOKEN_ID": "synthetic", "MODAL_TOKEN_SECRET": "synthetic",
    }
    values = configuration(environment, None)
    state = new_state(environment, values)
    state.update(phase="initialized", temporal_namespace_id=str(uuid4()))
    write_state(environment, state)
    with pytest.raises(ProductConfigurationError, match="Bound installations"):
        load_entrypoint_config(environment, operation=command)


def test_runtime_requires_explicit_existing_configuration(environment):
    from moyai.runtime import Runtime
    configured = load_product_config(environment)
    with pytest.raises(ValueError, match="explicit ProductConfig"):
        Runtime(configured.native_settings())


async def test_identity_failure_precedes_resource_start_and_admission(environment, monkeypatch):
    from temporalio.client import Client

    import moyai.temporal_identity as identity
    from moyai.runtime import Runtime

    configured = bound_config(environment)
    runtime = Runtime(configured.native_settings(), product_config=configured)
    monkeypatch.setattr(Client, "connect", AsyncMock(return_value=SimpleNamespace()))
    monkeypatch.setattr(identity, "verify_namespace_id", AsyncMock(side_effect=TemporalIdentityError("mismatch")))
    runtime.configure_tracing = Mock()
    runtime.product.start = AsyncMock()
    runtime.product.admit_role = AsyncMock()
    runtime.database.start = AsyncMock()
    runtime.stores.start = AsyncMock()
    with pytest.raises(TemporalIdentityError, match="mismatch"):
        await runtime.start()
    runtime.configure_tracing.assert_not_called()
    runtime.product.start.assert_not_called()
    runtime.product.admit_role.assert_not_called()
    runtime.database.start.assert_not_called()
    runtime.stores.start.assert_not_called()
    assert runtime.client is None


async def test_final_candidate_is_checked_before_it_can_be_cached(environment, monkeypatch):
    from temporalio.client import Client

    import moyai.temporal_identity as identity
    from moyai.runtime import Runtime

    configured = bound_config(environment)
    runtime = Runtime(configured.native_settings(), product_config=configured)
    candidate = SimpleNamespace()
    connect = AsyncMock(return_value=candidate)
    verifier = AsyncMock(side_effect=TemporalIdentityError("mismatch"))
    monkeypatch.setattr(Client, "connect", connect)
    monkeypatch.setattr(identity, "verify_namespace_id", verifier)
    try:
        with pytest.raises(TemporalIdentityError):
            await runtime.connect()
        assert runtime.client is None
        verifier.assert_awaited_once_with(candidate, configured.expected_temporal_namespace_id)
        assert connect.call_args.kwargs["plugins"]
        assert connect.call_args.kwargs["data_converter"]
        verifier.side_effect = None
        assert await runtime.connect() is candidate
        assert await runtime.connect() is candidate
        assert connect.await_count == 2
    finally:
        await runtime.close()


async def test_unknown_drain_operation_and_direct_resume_fail_before_database(environment, monkeypatch):
    from moyai import product_drain_cli as drain
    configured = bound_config({**environment, "MOYAI_RUNTIME_ROLE": "worker"})
    body = drain.DrainCommand(core="pydantic-v1", native_schema=configured.native_schema,
                              task_queue=configured.native_task_queue)
    create_engine = Mock(side_effect=AssertionError("must not create database engine"))
    monkeypatch.setattr(drain, "create_engine", create_engine)
    for operation in ("resuem", "", "enable"):
        with pytest.raises(drain.ProductDrainError, match="Unsupported"):
            await drain.execute(operation, body, config=configured)
    with pytest.raises(drain.ProductDrainError, match="deployment activate/resume"):
        await drain.execute("resume", body, config=configured)
    create_engine.assert_not_called()


async def test_status_works_without_temporal_when_installation_is_bound(environment, monkeypatch):
    from moyai import product_drain_cli as drain
    from moyai import product_start
    configured = bound_config(environment)
    body = drain.DrainCommand(core="pydantic-v1", native_schema=configured.native_schema,
                              task_queue=configured.native_task_queue)
    engine = SimpleNamespace(dispose=AsyncMock())
    monkeypatch.setattr(drain, "create_engine", Mock(return_value=engine))
    monkeypatch.setattr(drain, "async_sessionmaker", Mock())
    service = SimpleNamespace(status=AsyncMock(return_value={"paused": True}))
    monkeypatch.setattr(drain, "ProductDrainService", Mock(return_value=service))
    verify = AsyncMock(side_effect=AssertionError("status must not contact Temporal"))
    monkeypatch.setattr(product_start, "verify_installation_identity", verify)
    assert await drain.execute("status", body, config=configured) == {"paused": True}
    verify.assert_not_called()
    engine.dispose.assert_awaited_once()


@pytest.mark.parametrize("command", ["request", "resume"])
async def test_installer_writes_preserve_worker_fencing_and_only_resume_checks_identity(
    environment, monkeypatch, command,
):
    from app.runtime_compatibility import worker_fingerprint

    from moyai import product_drain_cli as drain
    from moyai import product_start
    configured = bound_config({**environment, "MOYAI_RUNTIME_ROLE": "worker"})
    body = drain.DrainCommand(
        core="pydantic-v1", native_schema=configured.native_schema, task_queue=configured.native_task_queue,
        expected_worker=drain.ExpectedWorker(
            pid=10, backend_start="2026-12-01T00:00:00+00:00", source_policy="a" * 64,
            worker_policy=worker_fingerprint(configured.legacy_settings()),
        ), expected_generation=3, request_key="original",
    )
    engine = SimpleNamespace(dispose=AsyncMock())
    create = Mock(return_value=engine)
    monkeypatch.setattr(drain, "create_engine", create)
    monkeypatch.setattr(drain.ProductRoleAuthority, "sessions", Mock())
    service = SimpleNamespace(request=AsyncMock(return_value={"paused": command == "request"}))
    monkeypatch.setattr(drain, "ProductDrainService", Mock(return_value=service))
    async def check(config):
        assert config is configured
        create.assert_not_called()
    verify = AsyncMock(side_effect=check)
    monkeypatch.setattr(product_start, "verify_installation_identity", verify)
    result = await drain.execute(command, body, config=configured, installation=configured.installation)
    assert result == {"paused": command == "request"}
    service.request.assert_awaited_once_with(
        paused=command == "request", expected_generation=3, request_key="original",
    )
    assert verify.await_count == (1 if command == "resume" else 0)
    engine.dispose.assert_awaited_once()


def test_unbound_fleet_candidate_keeps_its_separate_revision_admission(environment, monkeypatch):
    import moyai.deployment_config as deployment
    configured = bound_config(environment)
    state = {
        "scope": configured.installation.scope, "revision": TARGET, "phase": "initialized",
        "activation_pending": False,
    }
    values = {
        **environment, "MOYAI_BUILD_SHA": REVISION, "MOYAI_INSTALL_SCOPE": state["scope"],
        "MOYAI_FLEET_PROVIDER": "kubernetes", "MOYAI_FLEET_REQUIRED": "true",
    }
    monkeypatch.setattr(deployment, "read_state", lambda _: state)
    monkeypatch.setattr(deployment, "configuration", lambda *a, **kw: values)
    assert load_entrypoint_config(values, operation="serve").installation is None
    state["temporal_namespace_id"] = str(uuid4())
    with pytest.raises(InstallationError, match="cannot use external fleets"):
        load_entrypoint_config(values, operation="serve")


def test_kubernetes_role_clears_marker_before_receipt_failure(monkeypatch, tmp_path):
    import moyai.installation_context as adapter
    from moyai import kubernetes_runtime

    marker = tmp_path / "ready"
    marker.touch()
    monkeypatch.setattr(kubernetes_runtime, "MARKER", marker)
    def invalid(*args, **kwargs):
        assert not marker.exists()
        raise InstallationError("wrong receipt")
    monkeypatch.setattr(adapter, "load_entrypoint_config", invalid)
    with pytest.raises(InstallationError, match="wrong receipt"):
        kubernetes_runtime.serve("worker")
    assert not marker.exists()


def test_kubernetes_role_passes_config_without_reloading_environment(environment, monkeypatch, tmp_path):
    import moyai.installation_context as adapter
    from moyai import kubernetes_runtime, product_start

    configured = bound_config(environment)
    monkeypatch.setattr(kubernetes_runtime, "MARKER", tmp_path / "ready")
    monkeypatch.setattr(adapter, "load_entrypoint_config", lambda *a, **kw: configured)
    monkeypatch.setattr(kubernetes_runtime, "wait_for", Mock())
    start = Mock()
    monkeypatch.setattr(product_start, "start_product", start)
    monkeypatch.setattr(os, "environ", {"synthetic": "snapshot"})
    kubernetes_runtime.serve("api")
    start.assert_called_once_with(configured, host="0.0.0.0", port=8787)
    assert os.environ == {"synthetic": "snapshot"}


async def test_development_cli_cannot_replace_an_installed_temporal(environment, monkeypatch):
    from moyai import cli
    from moyai.product_deployment import ProductDeploymentError

    configured = bound_config(environment)
    monkeypatch.setattr(cli, "load_dotenv", Mock())
    monkeypatch.setattr(cli, "load_entrypoint_config", lambda *a, **kw: configured)
    constructor = Mock(side_effect=AssertionError("must not construct a Runtime"))
    monkeypatch.setattr(cli, "Runtime", constructor)
    with pytest.raises(ProductDeploymentError, match="replacement development server"):
        await cli.run(SimpleNamespace(command="dev", data_dir=None))
    constructor.assert_not_called()


@pytest.mark.parametrize("directory_key", [None, "DATA_DIR", "data_dir"])
async def test_cli_data_dir_selects_receipt_before_development_admission(tmp_path, monkeypatch, directory_key):
    from moyai import cli
    from moyai.product_deployment import ProductDeploymentError

    installed = tmp_path / "installed"
    environment = {
        "DATA_DIR": str(installed), "MOYAI_INSTALLATION_ID": "test", "MOYAI_INSTALL_TOPOLOGY": "split",
        "MOYAI_BUILD_SHA": REVISION, "MOYAI_DATABASE_URL": "postgresql://synthetic:password@localhost/test",
        "OBJECT_STORAGE_BUCKET": "synthetic", "MOYAI_PUBLIC_URL": "https://example.test",
        "TEMPORAL_ADDRESS": "localhost:7233", "TEMPORAL_NAMESPACE": "test",
        "LITELLM_API_BASE": "https://example.test/v1", "LITELLM_API_KEY": "synthetic",
        "AGENT_MODEL": "synthetic", "MODAL_TOKEN_ID": "synthetic", "MODAL_TOKEN_SECRET": "synthetic",
    }
    values = configuration(environment, None)
    state = new_state(environment, values)
    state.update(phase="initialized", activation_pending=False, temporal_namespace_id=str(uuid4()))
    write_state(environment, state)
    environment.pop("DATA_DIR")
    if directory_key is not None:
        environment[directory_key] = str(tmp_path / "unused")
    monkeypatch.setattr(os, "environ", environment)
    monkeypatch.setattr(cli, "load_dotenv", Mock())
    constructor = Mock(side_effect=AssertionError("must not construct a receipt-free Runtime"))
    monkeypatch.setattr(cli, "Runtime", constructor)
    with pytest.raises(ProductDeploymentError, match="replacement development server"):
        await cli.run(SimpleNamespace(command="dev", data_dir=str(installed)))
    constructor.assert_not_called()


async def test_cli_data_dir_override_does_not_hide_conflicting_raw_casing(tmp_path, monkeypatch):
    from moyai import cli

    monkeypatch.setattr(os, "environ", {"DATA_DIR": "first", "data_dir": "second"})
    monkeypatch.setattr(cli, "load_dotenv", Mock())
    constructor = Mock(side_effect=AssertionError("must not construct a Runtime"))
    monkeypatch.setattr(cli, "Runtime", constructor)
    with pytest.raises(ProductConfigurationError):
        await cli.run(SimpleNamespace(command="dev", data_dir=str(tmp_path)))
    constructor.assert_not_called()


async def test_cli_data_dir_preserves_receipt_free_development(tmp_path, monkeypatch):
    from moyai import cli

    class BeforeRuntimeStart(Exception):
        pass

    environment = {"DATA_DIR": str(tmp_path / "previous")}
    monkeypatch.setattr(os, "environ", environment)
    monkeypatch.setattr(cli, "load_dotenv", Mock())
    constructor = Mock(side_effect=BeforeRuntimeStart)
    monkeypatch.setattr(cli, "Runtime", constructor)
    with pytest.raises(BeforeRuntimeStart):
        await cli.run(SimpleNamespace(command="dev", data_dir=str(tmp_path / "selected")))
    settings, = constructor.call_args.args
    assert settings.data_dir == tmp_path / "selected"
    assert constructor.call_args.kwargs["product_config"] is None
    assert environment == {"DATA_DIR": str(tmp_path / "previous")}


async def test_transcript_repair_checks_identity_before_direct_database_start(environment, monkeypatch):
    import moyai.installation_context as adapter
    import moyai.runtime as resources
    from moyai import message_source_repair, product_start

    configured = bound_config(environment)
    monkeypatch.setattr(adapter, "load_entrypoint_config", lambda *a, **kw: configured)
    verify = AsyncMock(side_effect=TemporalIdentityError("identity mismatch"))
    monkeypatch.setattr(product_start, "verify_installation_identity", verify)
    constructor = Mock(side_effect=AssertionError("must not construct a Runtime"))
    monkeypatch.setattr(resources, "Runtime", constructor)
    with pytest.raises(TemporalIdentityError, match="identity mismatch"):
        await message_source_repair.run(apply=True)
    verify.assert_awaited_once_with(configured)
    constructor.assert_not_called()

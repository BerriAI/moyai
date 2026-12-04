"""Credential and namespace contracts; actual-app E2E is separate."""

import base64
import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from pydantic import SecretStr, ValidationError
from pydantic_ai.messages import ModelRequest
from temporalio.testing import WorkflowEnvironment
from test_guest_execution import start
from test_lambda_lifecycle import guest as guest_fixture

from moyai.guest_agent import GuestRunInput
from moyai.guest_contracts import GuestAccessDenied, GuestCredential
from moyai.guest_models import GuestNamespace
from moyai.guest_supervisor import GuestSupervisor
from moyai.guest_temporal import GuestNamespaces, GuestTokenIssuer
from moyai.guest_worker import GuestWorkerConfig, read_bootstrap
from moyai.lambda_control import LambdaControl, LambdaVM
from moyai.models import now
from moyai.settings import Settings

guest = guest_fixture


def private_key(key) -> SecretStr:
    return SecretStr(key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption(),
    ).decode())


def test_temporal_token_is_short_lived_and_grants_only_its_execution():
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    issuer = GuestTokenIssuer(private_key(key))
    execution, incarnation = str(uuid4()), str(uuid4())
    credential = GuestCredential(
        execution_id=execution, incarnation=incarnation,
        token=SecretStr("opaque-broker-token"), expires_at=(datetime.now(UTC) + timedelta(minutes=15)).isoformat(),
        root_id=str(uuid4()), model_operation_id=str(uuid4()),
    )
    token = issuer.issue(credential)
    public = jwt.PyJWK.from_dict(issuer.public.model_dump(mode="json")).key
    claims = jwt.decode(
        token.get_secret_value(), public, algorithms=["RS256"],
        options={"require": ["sub", "exp", "nbf", "iat"]},
    )
    assert claims["permissions"] == [f"moyai-guest-{execution}:write"]
    assert claims["sub"] == f"{execution}/{incarnation}"
    assert 0 < claims["exp"] - datetime.now(UTC).timestamp() <= 600
    assert jwt.get_unverified_header(token.get_secret_value())["kid"] == issuer.kid
    assert "PRIVATE" not in issuer.public.model_dump_json()
    assert token.get_secret_value() not in repr(token)
    with pytest.raises(GuestAccessDenied):
        issuer.issue(credential.model_copy(update={"expires_at": now()}))


def test_signer_rejects_shared_algorithm_assumptions():
    with pytest.raises(ValueError, match="dedicated RSA"):
        GuestTokenIssuer(private_key(ec.generate_private_key(ec.SECP256R1())))
    with pytest.raises(ValueError, match="at least 2048"):
        GuestTokenIssuer(private_key(rsa.generate_private_key(public_exponent=65537, key_size=1024)))


def config() -> GuestWorkerConfig:
    execution, incarnation = uuid4(), uuid4()
    return GuestWorkerConfig(
        broker_url="https://broker.example.test", execution_id=execution, incarnation=incarnation,
        broker_token=SecretStr("b" * 43), temporal_address="temporal.example.test:7233",
        temporal_namespace=f"moyai-guest-{execution}", temporal_namespace_id=uuid4(),
        temporal_token=SecretStr("synthetic-scoped-token"),
        request=GuestRunInput(str(uuid4()), str(uuid4()), "Safe unit-test task"),
    )


def test_namespace_preserves_execution_history_across_computer_replacement():
    original = config()
    with pytest.raises(ValidationError, match="own provisioned namespace"):
        GuestWorkerConfig.model_validate({
            **json.loads(original.private_json()), "temporal_namespace": f"moyai-guest-{original.incarnation}",
        })
    replacement = GuestWorkerConfig.model_validate({
        **json.loads(original.private_json()), "incarnation": str(uuid4()),
    })
    assert replacement.temporal_namespace == original.temporal_namespace
    assert GuestWorkerConfig.model_validate_json(original.private_json()) == original
    assert original.broker_token.get_secret_value() not in repr(original)


def test_agent_rechecks_file_permissions_on_credential_refresh(tmp_path):
    path = tmp_path / "bootstrap.json"
    original = config()
    path.write_text(original.private_json())
    path.chmod(0o600)
    assert read_bootstrap(path) == original
    path.chmod(0o644)
    with pytest.raises(ValueError, match="private"):
        read_bootstrap(path)


def test_bootstrap_refresh_uses_private_file_and_fixed_supervisor_command(guest, tmp_path, monkeypatch):
    original = config()
    commands = []
    monkeypatch.setattr(guest, "AGENT_DIRECTORY", tmp_path / "run")
    monkeypatch.setattr(guest, "WORKSPACE", object())
    monkeypatch.setattr(guest.os, "chown", lambda *args: None)
    monkeypatch.setattr(guest.os, "fchown", lambda *args: None)
    monkeypatch.setattr(
        guest, "command", lambda body, *, protected: commands.append((body, protected)) or {"state": "running"},
    )
    for value in (original, original.model_copy(update={"temporal_token": SecretStr("renewed-token")})):
        assert guest.dispatch("/agent/bootstrap", json.loads(value.private_json())) == {"state": "running"}
    assert commands[0] == commands[1]
    assert commands[0][1] is True
    assert "env" not in commands[0][0]
    path = tmp_path / "run" / original.incarnation.hex / "bootstrap.json"
    assert path.stat().st_mode & 0o777 == 0o440
    assert path.parent.stat().st_mode & 0o777 == 0o710
    saved = GuestWorkerConfig.model_validate_json(path.read_bytes())
    assert saved.temporal_token.get_secret_value() == "renewed-token"
    assert saved.broker_token == original.broker_token
    assert original.broker_token.get_secret_value() not in json.dumps(commands)
    other = uuid4()
    changed = original.model_copy(update={"execution_id": other, "temporal_namespace": f"moyai-guest-{other}"})
    with pytest.raises(ValueError, match="identity changed"):
        guest.dispatch("/agent/bootstrap", json.loads(changed.private_json()))
    assert len(commands) == 2
    guest.BUSY = "checkpoint-in-progress"
    assert guest.dispatch("/agent/stop", {"id": original.incarnation.hex}) == {"ok": True}
    assert not path.exists()
    guest.BUSY = None
    with pytest.raises(RuntimeError, match="stopped"):
        guest.dispatch("/agent/bootstrap", original.private_payload())
    assert not path.exists() and len(commands) == 2


async def test_namespace_registration_is_idempotent_and_bound_to_recorded_uuid(runtime, active):
    credential, scope, _ = await start(runtime, active)
    async with await WorkflowEnvironment.start_local() as env:
        namespaces = GuestNamespaces(runtime.database, env.client)
        name, namespace_id = await namespaces.ensure(scope)
        assert name == f"moyai-guest-{credential.execution_id}"
        assert await namespaces.ensure(scope) == (name, namespace_id)
        async with runtime.database.sessions.begin() as db:
            row = await db.get(GuestNamespace, credential.execution_id)
            assert row is not None and row.namespace_id == str(namespace_id)
            row.namespace_id = str(uuid4())
        with pytest.raises(GuestAccessDenied):
            await namespaces.ensure(scope)
        async with runtime.database.sessions.begin() as db:
            row = await db.get(GuestNamespace, credential.execution_id)
            assert row is not None
            row.namespace_id = str(namespace_id)
            row.retired_at = now()
        with pytest.raises(GuestAccessDenied):
            await namespaces.ensure(scope)
        with pytest.raises(GuestAccessDenied):
            await namespaces.ensure(replace(scope, guest=replace(scope.guest, incarnation=str(UUID(int=1)))))


async def test_renewal_preserves_operation_ids_and_does_not_revive_retired_guest(runtime, active):
    credential, scope, _ = await start(runtime, active)
    renewed = await runtime.database.guests.renew(scope)
    assert renewed.expires_at > credential.expires_at
    assert renewed.model_dump(exclude={"expires_at"}) == credential.model_dump(exclude={"expires_at"})
    resolved = await runtime.database.guests.resolve(
        renewed.execution_id, credential.token.get_secret_value(), renewed.model_operation_id,
    )
    assert resolved == scope
    await runtime.database.guests.retire(scope)
    with pytest.raises(GuestAccessDenied):
        await runtime.database.guests.renew(scope)


async def test_expired_credential_cannot_be_renewed(runtime, active):
    from moyai.guest_models import GuestExecution

    credential, scope, _ = await start(runtime, active)
    async with runtime.database.sessions.begin() as db:
        row = await db.get(GuestExecution, credential.execution_id)
        row.expires_at = (datetime.now(UTC) - timedelta(minutes=1)).isoformat()
    with pytest.raises(GuestAccessDenied):
        await runtime.database.guests.renew(scope)


async def test_wrong_incarnation_cannot_renew_execution(runtime, active):
    _, scope, _ = await start(runtime, active)
    with pytest.raises(GuestAccessDenied):
        await runtime.database.guests.renew(replace(
            scope, guest=replace(scope.guest, incarnation=str(uuid4())),
        ))


async def test_supervisor_binds_bootstrap_and_revokes_before_remote_cleanup(runtime, active):
    credential, scope, workspace = await start(runtime, active)
    control = LambdaControl(Settings(
        _env_file=None, guest_execution_enabled=True, guest_temporal_address="temporal.test.invalid:443",
        lambda_image="pinned", lambda_image_version="3.0",
    ))
    control.image_version = AsyncMock(return_value={"imageArn": "pinned", "additionalOsCapabilities": ["ALL"]})
    vm = LambdaVM(control, {"microvmId": "test", "imageArn": "pinned", "imageVersion": "old"})
    vm.transport_token = "synthetic-transport-token"
    vm.running = AsyncMock()
    health = {"bootstrapped": True, "protected_agent": True, "guest_protocol": credential.protocol}
    vm.request = AsyncMock(return_value=health)
    control.get = AsyncMock(return_value=vm)
    async with await WorkflowEnvironment.start_local() as env:
        supervisor = GuestSupervisor(
            control, GuestNamespaces(runtime.database, env.client),
            GuestTokenIssuer(private_key(rsa.generate_private_key(public_exponent=65537, key_size=2048))),
            runtime.objects, broker_url="https://broker.test.invalid",
        )
        args = (active[2].scope, workspace, [ModelRequest.user_text_prompt(active[2].prompt)])
        with pytest.raises(GuestAccessDenied):
            await supervisor.launch_or_refresh(*args)
        vm.request.assert_not_awaited()
        vm.vm["imageVersion"] = "3.0"
        assert await supervisor.launch_or_refresh(*args) == scope.guest
        path, body = vm.request.await_args.args
        assert path == "/agent/bootstrap"
        conf = GuestWorkerConfig.model_validate(body)
        assert conf.broker_token == credential.token and str(conf.incarnation) == credential.incarnation
        # The actual command transport keeps an "uncertain" marker until its
        # wait thread has persisted the exit code. Don't retire a running VM.
        vm.request.side_effect = [health, {"state": "uncertain", "stdout": "", "stderr": ""}]
        assert await supervisor.completed(scope) is None
        # A VM's claim is not an accepted broker result.
        raw = json.dumps({"protocol": 2, "terminal_operation_id": str(uuid4())}).encode()
        vm.request.side_effect = [
            health,
            {"state": "done", "exit_code": 0, "stdout": base64.b64encode(raw).decode()},
        ]
        with pytest.raises(PermissionError):
            await supervisor.completed(scope)
        control.get.side_effect = TimeoutError()
        with pytest.raises(TimeoutError):
            await supervisor.stop(scope)
        with pytest.raises(GuestAccessDenied):
            await runtime.database.guests.resolve(credential.execution_id, conf.broker_token.get_secret_value(),
                                                 credential.model_operation_id)

"""Credential and namespace contracts; actual-app E2E is separate."""

import json
from datetime import UTC, datetime, timedelta
from unittest.mock import create_autospec
from uuid import uuid4

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from pydantic import SecretStr, ValidationError
from test_lambda_lifecycle import guest as guest_fixture

from moyai.guest_agent import GuestRunInput
from moyai.guest_contracts import GuestAccessDenied, GuestCredential
from moyai.guest_temporal import GuestTokenIssuer
from moyai.guest_worker import GuestWorkerConfig, read_bootstrap
from moyai.models import now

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
    monkeypatch.setattr(guest, "AGENT_DIRECTORY", tmp_path / "run")
    monkeypatch.setattr(guest, "WORKSPACE", object())
    monkeypatch.setattr(guest.os, "chown", lambda *args: None)
    monkeypatch.setattr(guest.os, "fchown", lambda *args: None)
    command = create_autospec(guest.command, return_value={"state": "running"})
    monkeypatch.setattr(guest, "command", command)
    for value in (original, original.model_copy(update={"temporal_token": SecretStr("renewed-token")})):
        assert guest.dispatch("/agent/bootstrap", json.loads(value.private_json())) == {"state": "running"}
    path = tmp_path / "run" / original.incarnation.hex / "bootstrap.json"
    assert command.call_args_list[0] == command.call_args_list[1]
    command.assert_called_with({"id": original.incarnation.hex}, agent_config=path)
    assert path.stat().st_mode & 0o777 == 0o440
    assert path.parent.stat().st_mode & 0o777 == 0o710
    saved = GuestWorkerConfig.model_validate_json(path.read_bytes())
    assert saved.temporal_token.get_secret_value() == "renewed-token"
    assert saved.broker_token == original.broker_token
    other = uuid4()
    changed = original.model_copy(update={"execution_id": other, "temporal_namespace": f"moyai-guest-{other}"})
    with pytest.raises(ValueError, match="identity changed"):
        guest.dispatch("/agent/bootstrap", json.loads(changed.private_json()))
    assert command.call_count == 2
    guest.BUSY = "checkpoint-in-progress"
    assert guest.dispatch("/agent/stop", {"id": original.incarnation.hex}) == {"ok": True}
    assert not path.exists()
    guest.BUSY = None
    with pytest.raises(RuntimeError, match="stopped"):
        guest.dispatch("/agent/bootstrap", original.private_payload())
    assert not path.exists() and command.call_count == 2

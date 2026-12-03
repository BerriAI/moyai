"""Persistent configuration for an isolated Docker installation."""

from __future__ import annotations

import hashlib
import ipaddress
import json
import os
import re
import secrets
import stat
import tempfile
from collections.abc import Mapping
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from cryptography.fernet import Fernet


class InstallationError(RuntimeError):
    """An operator-facing error that contains no credential values."""


SECRET_NAMES = (
    "WORKSPACE_PASSWORD", "SESSION_SECRET", "ENCRYPTION_KEY", "MOYAI_NATIVE_ENCRYPTION_KEY",
)


def state_path(environment: Mapping[str, str]) -> Path:
    directories = {value for key, value in environment.items() if key.lower() == "data_dir"}
    if len(directories) > 1:
        raise InstallationError("Conflicting case variants for DATA_DIR.")
    return Path(next(iter(directories), "/data")) / "installation.json"


def read_state(environment: Mapping[str, str]) -> dict | None:
    path = state_path(environment)
    if not path.exists() and not path.is_symlink():
        return None
    return validate_state(read_private_json(path))


def read_private_bytes(path: Path) -> bytes:
    """Read a bounded private regular file without following its final symlink."""
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_nlink != 1:
            raise InstallationError("Protect installation and checkpoint files with mode 0600 and no links.")
        if info.st_size > 4 * 1024 * 1024:
            raise InstallationError("The installation or checkpoint file exceeds its size limit.")
        return handle.read(4 * 1024 * 1024 + 1)


def read_private_json(path: Path) -> dict:
    try:
        value = json.loads(read_private_bytes(path))
        if not isinstance(value, dict):
            raise TypeError
        return value
    except (ValueError, TypeError, UnicodeError):
        raise InstallationError("The installation or checkpoint JSON is invalid.") from None


def validate_state(state: dict) -> dict:
    try:
        if (
            state["version"] != 1 or not isinstance(state["scope"], str)
            or not isinstance(state["secrets"], dict)
            or any(not state["secrets"].get(name) for name in SECRET_NAMES)
            or state["phase"] not in {"prepared", "initialized", "failed", "upgrading"}
        ):
            raise ValueError
        if "temporal_namespace_id" in state:
            from .temporal_identity import parse_namespace_id
            parse_namespace_id(state["temporal_namespace_id"])
        return state
    except (ValueError, KeyError, TypeError, RuntimeError):
        raise InstallationError("The installation state is invalid; restore its protected backup.") from None


def write_state(environment: Mapping[str, str], state: dict) -> None:
    write_private_json(state_path(environment), state)


def write_private_json(path: Path, value: dict, *, replace: bool = True) -> None:
    write_private_bytes(path, (json.dumps(value, sort_keys=True) + "\n").encode(), replace=replace)


def write_private_bytes(path: Path, value: bytes, *, replace: bool = True) -> None:
    """Publish a private durable file; before-images must never overwrite a name."""
    missing = []
    ancestor = path.parent
    while not ancestor.exists():
        missing.append(ancestor)
        ancestor = ancestor.parent
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    for directory in reversed(missing):
        parent = os.open(directory.parent, os.O_RDONLY)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    descriptor, temporary = tempfile.mkstemp(prefix=".installation-", dir=path.parent)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(value)
            handle.flush()
            os.fsync(handle.fileno())
        if replace:
            os.replace(temporary, path)
        else:
            os.link(temporary, path)
            Path(temporary).unlink()
        parent = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


@contextmanager
def standalone_lock(environment: Mapping[str, str]):
    import fcntl

    path = state_path(environment).parent / ".standalone-runtime.lock"
    with path.open("a") as handle:
        os.chmod(path, 0o600)
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise InstallationError("The standalone application is still running; stop it before maintenance.") from None
        yield


def _required(environment: Mapping[str, str], name: str) -> str:
    value = environment.get(name, "").strip()
    if not value:
        raise InstallationError(f"Configure {name} in the installation's .env file.")
    return value


def _public_origin(value: str) -> str:
    try:
        parsed = urlsplit(value)
        loopback = parsed.hostname == "localhost"
        if parsed.hostname and not loopback:
            try:
                loopback = ipaddress.ip_address(parsed.hostname).is_loopback
            except ValueError:
                pass
        if (
            not parsed.hostname or parsed.username or parsed.password
            or parsed.query or parsed.fragment
            or not (parsed.scheme == "https" or parsed.scheme == "http" and loopback)
        ):
            raise ValueError
        from app.public_url import base_path
        base_path(value)
        _ = parsed.port
        return value.rstrip("/")
    except ValueError:
        raise InstallationError("MOYAI_PUBLIC_URL must be an HTTPS URL with an optional canonical path, or loopback HTTP for local tests.") from None


def build_revision(environment: Mapping[str, str]) -> str:
    embedded = Path("/app/build-revision")
    revision = embedded.read_text().strip() if embedded.is_file() else environment.get("MOYAI_BUILD_SHA", "")
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise InstallationError("Use a release image built with its full MOYAI_BUILD_SHA.")
    supplied = environment.get("MOYAI_BUILD_SHA")
    if supplied and supplied != revision:
        raise InstallationError("MOYAI_BUILD_SHA differs from the image's embedded revision.")
    return revision


def configuration(environment: Mapping[str, str], state: dict | None, *, role: str = "coordinator") -> dict[str, str]:
    from .configuration_policy import ConfigurationPolicyError, validate_install_environment

    try:
        validate_install_environment(environment)
    except ConfigurationPolicyError as error:
        raise InstallationError(str(error)) from None
    values = dict(environment)
    values.setdefault("DATA_DIR", str(state_path(environment).parent))
    authority = {"DATA_DIR": values["DATA_DIR"]}
    topology = values.get("MOYAI_INSTALL_TOPOLOGY", "standalone")
    if topology not in {"standalone", "split"}:
        raise InstallationError("MOYAI_INSTALL_TOPOLOGY must be standalone or split.")
    name = values.get("MOYAI_INSTALLATION_ID", "moyai")
    if not re.fullmatch(r"[a-z][a-z0-9]{0,7}", name):
        raise InstallationError("MOYAI_INSTALLATION_ID must have 1–8 lowercase letters/digits, starting with a letter.")
    database = _required(values, "MOYAI_DATABASE_URL")
    try:
        address = urlsplit(database)
        if (
            address.scheme not in {"postgres", "postgresql"} or not address.hostname or not address.path.strip("/")
            or address.fragment or any(character.isspace() for character in database)
        ):
            raise ValueError
        _ = address.port
    except ValueError:
        raise InstallationError("MOYAI_DATABASE_URL must select a PostgreSQL database.") from None
    connected = values.get("MOYAI_GATEWAY_CONNECTION_MODE", "legacy") == "connected"
    if connected:
        from .connected_apps.contracts import canonical_base
        if topology != "split":
            raise InstallationError("Connected Gateway mode requires the canonical singlePod installation.")
        try:
            gateway_base = canonical_base(_required(values, "MOYAI_GATEWAY_CONNECTION_BASE_URL"))
        except ValueError:
            raise InstallationError("Configure a canonical HTTPS Gateway URL.") from None
        if values.get("LITELLM_API_KEY"):
            raise InstallationError("Connected mode must not configure a shared LITELLM_API_KEY.")
        values.update(LITELLM_API_BASE=gateway_base + "/v1", LITELLM_API_KEY="", AGENT_MODEL="moyai-connected/unselected")
        authority.update(LITELLM_API_BASE=values["LITELLM_API_BASE"], LITELLM_API_KEY="", AGENT_MODEL=values["AGENT_MODEL"])
    for field in (("OBJECT_STORAGE_BUCKET",) if connected else (
        "OBJECT_STORAGE_BUCKET", "LITELLM_API_BASE", "LITELLM_API_KEY", "AGENT_MODEL",
    )):
        _required(values, field)
    provider = values.get("SANDBOX_PROVIDER", "modal")
    if provider == "modal":
        for field in ("MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"):
            _required(values, field)
    elif provider == "lambda":
        for field in ("LAMBDA_REGION", "LAMBDA_IMAGE", "LAMBDA_IMAGE_VERSION", "LAMBDA_CHECKPOINT_BUCKET"):
            _required(values, field)
    elif provider == "kubernetes":
        for field in ("KUBERNETES_SANDBOX_NAMESPACE", "KUBERNETES_SANDBOX_IMAGE"):
            _required(values, field)
    else:
        raise InstallationError("SANDBOX_PROVIDER must be modal, lambda or kubernetes.")
    modal_runtime = values.get("MOYAI_MODAL_RUNTIME", values.get("MODAL_FUNCTION_RUNTIME", "vm"))
    if modal_runtime not in {"gvisor", "vm"}:
        raise InstallationError("MOYAI_MODAL_RUNTIME must be gvisor or vm.")
    if values.get("MODAL_FUNCTION_RUNTIME", modal_runtime) != modal_runtime:
        raise InstallationError("MOYAI_MODAL_RUNTIME and MODAL_FUNCTION_RUNTIME must agree.")
    values["MOYAI_MODAL_RUNTIME"] = modal_runtime
    authority["MOYAI_MODAL_RUNTIME"] = modal_runtime
    public_url = _public_origin(_required(values, "MOYAI_PUBLIC_URL"))
    from app.public_url import base_path, broker_base_url
    try:
        resolved_broker = broker_base_url(public_url, values.get("MOYAI_BROKER_URL", ""))
    except ValueError as error:
        raise InstallationError(str(error)) from None
    if "MOYAI_BASE_PATH" in values and values["MOYAI_BASE_PATH"] != base_path(public_url):
        raise InstallationError("MOYAI_BASE_PATH must match the path in MOYAI_PUBLIC_URL.")
    temporal_mode = values.get("MOYAI_TEMPORAL_MODE", "external")
    if temporal_mode not in {"external", "bundled"}:
        raise InstallationError("MOYAI_TEMPORAL_MODE must be external or bundled.")
    namespace = values.get("TEMPORAL_NAMESPACE", "")
    if temporal_mode == "bundled":
        namespace = namespace or f"{name}-moyai"
        bundled = {
            "TEMPORAL_ADDRESS": values.get("TEMPORAL_ADDRESS") or "temporal:7233",
            "TEMPORAL_TLS": "false", "TEMPORAL_API_KEY": "",
        }
        values.update(bundled)
        authority.update(bundled)
    else:
        _required(values, "TEMPORAL_ADDRESS")
        namespace = _required(values, "TEMPORAL_NAMESPACE")
    product_schema = "moyai" if name == "moyai" else f"moyai_{name}"
    native_schema = product_schema + "_n"
    original_prefix = values.get("OBJECT_STORAGE_PREFIX", "").strip("/") or f"{name}/product"
    native_prefix = values.get("MOYAI_NATIVE_OBJECT_PREFIX", "").strip("/") or f"{name}/native"
    if (
        original_prefix == native_prefix or original_prefix.startswith(native_prefix + "/")
        or native_prefix.startswith(original_prefix + "/")
    ):
        raise InstallationError("Product and native object prefixes must be separate.")
    scope = {
        "topology": topology, "installation": name, "database": address._replace(
            netloc=f"{address.hostname}:{address.port or 5432}", fragment="",
        ).geturl(),
        "product_schema": product_schema, "native_schema": native_schema,
        "bucket": values["OBJECT_STORAGE_BUCKET"], "endpoint": values.get("OBJECT_STORAGE_ENDPOINT", ""),
        "region": values.get("OBJECT_STORAGE_REGION", "us-east-1"),
        "product_prefix": original_prefix, "native_prefix": native_prefix,
        "temporal_address": values["TEMPORAL_ADDRESS"], "temporal_namespace": namespace,
        "public_url": public_url,
    }
    if connected:
        scope["gateway_connection"] = values["MOYAI_GATEWAY_CONNECTION_BASE_URL"]
    digest = hashlib.sha256(json.dumps(scope, sort_keys=True).encode()).hexdigest()
    if state is not None:
        if state["scope"] != digest:
            raise InstallationError("The installation's data destination or topology changed; use an explicit migration.")
        for field in SECRET_NAMES:
            supplied = values.get(field)
            if supplied and supplied != state["secrets"][field]:
                raise InstallationError(f"{field} differs from the persisted installation key; restore the original value.")
        values.update(state["secrets"])
        authority.update(state["secrets"])
        if connected and "gateway_installation_id" not in state:
            raise InstallationError("Connected mode requires an explicitly initialized Gateway installation identity.")
        if not connected and state.get("gateway_installation_id"):
            raise InstallationError("Drain and migrate the connected installation before changing authentication mode.")
    authority.update(
        MOYAI_CORE="pydantic",
        MOYAI_PRODUCT_MODE="existing" if topology == "split" else "standalone",
        MOYAI_RUNTIME_ROLE=role if topology == "split" else "standalone",
        MOYAI_NATIVE_SCHEMA_MODE="verify",
        MOYAI_DATABASE_INITIALIZE="false",
        MOYAI_NATIVE_DATABASE_SCHEMA=native_schema,
        MOYAI_PUBLIC_URL=public_url,
        MOYAI_BROKER_URL=resolved_broker,
        MOYAI_SECURE_COOKIES=str(public_url.startswith("https://")).lower(),
        MOYAI_BUILD_SHA=build_revision(values),
        MOYAI_WORKER_SHUTDOWN_SECONDS="240",
        MOYAI_HTTP_SHUTDOWN_SECONDS="270",
        TEMPORAL_ENABLED="true",
        TEMPORAL_TLS=values.get("TEMPORAL_TLS", "true"),
        TEMPORAL_NAMESPACE=namespace,
        TEMPORAL_TASK_QUEUE=f"{name}-original-v1" if topology == "split" else f"{name}-native-v1",
        OBJECT_STORAGE_PREFIX=original_prefix,
        MOYAI_NATIVE_OBJECT_PREFIX=native_prefix,
        MOYAI_ARTIFACT_BUCKET=values["OBJECT_STORAGE_BUCKET"],
        MOYAI_ARTIFACT_ENDPOINT=values.get("OBJECT_STORAGE_ENDPOINT", ""),
        MOYAI_ARTIFACT_REGION=values.get("OBJECT_STORAGE_REGION", "us-east-1"),
        MOYAI_NATIVE_ARTIFACT_PREFIX=native_prefix,
        MOYAI_NATIVE_TASK_QUEUE=f"{name}-native-v1",
        MOYAI_NATIVE_KEY_FORMAT="sha256-text-fernet-v1",
        MOYAI_NATIVE_OBJECT_FORMAT="fernet-hmac-sha256-v1",
        MOYAI_MODAL_APP=values.get("MODAL_APP_NAME") or f"{name}-moyai",
        PASSWORD_LOGIN_ENABLED=values.get("PASSWORD_LOGIN_ENABLED", "true"),
        GOOGLE_ALLOWED_DOMAINS=values.get("GOOGLE_ALLOWED_DOMAINS", ""),
        GOOGLE_ADMIN_EMAILS=values.get("GOOGLE_ADMIN_EMAILS", ""),
        SESSION_TITLES_ENABLED=values.get("SESSION_TITLES_ENABLED", "false"),
        MAINTENANCE_DRAIN="false",
        MOYAI_INSTALL_SCOPE=digest,
    )
    if topology == "split":
        authority.update(
            MOYAI_DATABASE_SCHEMA=product_schema, MOYAI_NATIVE_SCHEMA=native_schema,
            MOYAI_SCHEMA_MODE="verify", MOYAI_SEPARATE_BROKER="true", MOYAI_COORDINATOR_HANDOFF="true",
        )
    else:
        for field in ("MOYAI_DATABASE_SCHEMA", "MOYAI_NATIVE_SCHEMA", "MOYAI_SCHEMA_MODE"):
            values.pop(field, None)
        authority.update(MOYAI_SEPARATE_BROKER="false", MOYAI_COORDINATOR_HANDOFF="false")
    authority["MOYAI_DATABASE_URL"] = database
    authority["MODAL_APP_NAME"] = authority["MOYAI_MODAL_APP"]
    identity_required = values.get("MOYAI_TEMPORAL_REQUIRE_IDENTITY", "false")
    if identity_required not in {"true", "false"}:
        raise InstallationError("MOYAI_TEMPORAL_REQUIRE_IDENTITY must be true or false.")
    authority["MOYAI_TEMPORAL_REQUIRE_IDENTITY"] = identity_required
    try:
        validate_install_environment(environment, authority)
    except ConfigurationPolicyError as error:
        raise InstallationError(str(error)) from None
    # Raw duplicates have already agreed. Publish each owned key only once,
    # including when normalization changed its original canonical value.
    values = {key: value for key, value in values.items() if key.upper() not in authority}
    values.update(authority)
    if values.get("MOYAI_PRODUCT_LOCAL_REHEARSAL", "false") != "false":
        raise InstallationError("The deployment package does not enable local-rehearsal bypasses.")
    return values


def new_state(environment: Mapping[str, str], values: Mapping[str, str]) -> dict:
    generated = {
        "WORKSPACE_PASSWORD": secrets.token_urlsafe(24),
        "SESSION_SECRET": secrets.token_urlsafe(48),
        "ENCRYPTION_KEY": Fernet.generate_key().decode(),
        "MOYAI_NATIVE_ENCRYPTION_KEY": secrets.token_urlsafe(48),
    }
    for name in SECRET_NAMES:
        if environment.get(name):
            generated[name] = environment[name]
    if len(generated["WORKSPACE_PASSWORD"]) < 16:
        raise InstallationError("WORKSPACE_PASSWORD must contain at least 16 characters.")
    if min(len(generated[name]) for name in SECRET_NAMES[1:]) < 32:
        raise InstallationError("Supply session/encryption keys with at least 32 characters.")
    try:
        Fernet(generated["ENCRYPTION_KEY"].encode())
    except (ValueError, TypeError):
        raise InstallationError("ENCRYPTION_KEY must be a Fernet key.") from None
    state = {
        "version": 1, "scope": values["MOYAI_INSTALL_SCOPE"], "secrets": generated,
        "phase": "prepared", "revision": values["MOYAI_BUILD_SHA"], "activation_pending": True,
        "standalone_lock_protocol": 1,
    }
    if values.get("MOYAI_GATEWAY_CONNECTION_MODE") == "connected":
        if values.get("MOYAI_GATEWAY_CONNECTION_KEY_SOURCE", "persistentFile") == "existingSecret":
            from .connected_apps.keys import InstallationKeys
            path = Path(_required(values, "MOYAI_GATEWAY_CONNECTION_KEY_FILE"))
            try:
                identity = UUID(read_private_json(path)["installation_id"])
                InstallationKeys.read(path, identity)
            except (ValueError, KeyError, OSError):
                raise InstallationError("The external Gateway keystore is invalid.") from None
        else:
            identity = uuid4()
        state["gateway_installation_id"] = str(identity)
    return state

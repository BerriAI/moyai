"""Configure a fresh Docker bundle without a host Python or Node installation."""

from __future__ import annotations

import argparse
import getpass
import json
import os
import re
import secrets
import tempfile
from collections.abc import Mapping
from pathlib import Path

from . import deployment_checks
from .deployment_config import SECRET_NAMES, InstallationError, build_revision, configuration, new_state

ENVIRONMENT_FILE = "compose.environment.json"
SECRETS = (
    "MOYAI_DATABASE_URL", "LITELLM_API_KEY", "MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET",
    "OBJECT_STORAGE_ACCESS_KEY_ID", "OBJECT_STORAGE_SECRET_ACCESS_KEY", "OBJECT_STORAGE_SESSION_TOKEN",
    "TEMPORAL_API_KEY", "MOYAI_TEMPORAL_DATABASE_PASSWORD",
    "SLACK_CLIENT_SECRET", "SLACK_SIGNING_SECRET", "SLACK_BOT_TOKEN",
    "GITHUB_CLIENT_SECRET", "LINEAR_CLIENT_SECRET", "NOTION_CLIENT_SECRET",
    "GOOGLE_APPS_CLIENT_SECRET",
    "CLOUDFLARE_ACCESS_CLIENT_ID", "CLOUDFLARE_ACCESS_CLIENT_SECRET", *SECRET_NAMES,
    "OKTA_CLIENT_SECRET", "ENTRA_CLIENT_SECRET",
)
DEFAULTS = {
    "MOYAI_INSTALLATION_ID": "moyai",
    "MOYAI_BIND_ADDRESS": "127.0.0.1",
    "MOYAI_PORT": "8787",
    "MOYAI_PUBLIC_URL": "",
    "MOYAI_BROKER_URL": "",
    "MOYAI_DATABASE_URL": "",
    "OBJECT_STORAGE_BUCKET": "",
    "OBJECT_STORAGE_REGION": "us-east-1",
    "OBJECT_STORAGE_ENDPOINT": "",
    "OBJECT_STORAGE_PREFIX": "",
    "MOYAI_NATIVE_OBJECT_PREFIX": "",
    "LITELLM_API_BASE": "",
    "MOYAI_CUSTOMER_ORG_ALIAS": "",
    "AGENT_MODEL": "",
    "MODAL_APP_NAME": "",
    "MOYAI_MODAL_RUNTIME": "vm",
    "SANDBOX_PROVIDER": "modal",
    "LAMBDA_REGION": "us-east-1",
    "LAMBDA_PROFILE": "",
    "LAMBDA_IMAGE": "",
    "LAMBDA_IMAGE_VERSION": "",
    "LAMBDA_CHECKPOINT_BUCKET": "",
    "LAMBDA_CHECKPOINT_PREFIX": "moyai-native-lambda",
    "LAMBDA_EXECUTION_ROLE_ARN": "",
    "LAMBDA_EGRESS_CONNECTOR": "",
    "MOYAI_COMPUTER_TIMEOUT": "3600",
    "MOYAI_COMPUTER_IDLE_TIMEOUT": "600",
    "SNAPSHOT_TIMEOUT_SECONDS": "900",
    "SLACK_CLIENT_ID": "",
    "GITHUB_CLIENT_ID": "",
    "LINEAR_CLIENT_ID": "",
    "NOTION_CLIENT_ID": "",
    "GOOGLE_APPS_CLIENT_ID": "",
    "SLACK_BOT_ENABLED": "false",
    "SLACK_SESSION_USERS": "",
    "SLACK_THREAD_CHAT_ENABLED": "true",
    "SLACK_DM_ENABLED": "true",
    "SLACK_IDENTITY_LINKING_ENABLED": "true",
    "SLACK_TEAM_ID": "",
    "GOOGLE_ALLOWED_DOMAINS": "",
    "ENTRA_TENANT_ID": "",
    "ENTRA_CLIENT_ID": "",
    "OKTA_ISSUER": "",
    "OKTA_CLIENT_ID": "",
    "OKTA_ALLOWED_DOMAINS": "",
    "OKTA_ADMIN_EMAILS": "",
    "TEMPORAL_ADDRESS": "",
    "TEMPORAL_NAMESPACE": "",
    "TEMPORAL_TLS": "true",
    **dict.fromkeys(SECRETS, ""),
}
PROMPTS = (
    ("MOYAI_INSTALLATION_ID", "Installation ID (1–8 lowercase letters/digits)", False),
    ("MOYAI_PUBLIC_URL", "Public HTTPS URL (optional path)", False),
    ("MOYAI_DATABASE_URL", "PostgreSQL connection URL", True),
    ("OBJECT_STORAGE_BUCKET", "Private S3 bucket", False),
    ("OBJECT_STORAGE_REGION", "S3 region", False),
    ("OBJECT_STORAGE_ENDPOINT", "S3 endpoint (blank for AWS)", False),
    ("OBJECT_STORAGE_ACCESS_KEY_ID", "S3 access key (blank for workload credentials)", True),
    ("OBJECT_STORAGE_SECRET_ACCESS_KEY", "S3 secret key (blank for workload credentials)", True),
    ("LITELLM_API_BASE", "Model gateway URL, including /v1", False),
    ("LITELLM_API_KEY", "Model gateway API key", True),
    ("AGENT_MODEL", "Responses-capable model name", False),
    ("WORKSPACE_PASSWORD", "Initial administrator password (blank to generate)", True),
)
SANDBOX_PROMPTS = {
    "modal": (
        ("MODAL_TOKEN_ID", "Modal token ID", True),
        ("MODAL_TOKEN_SECRET", "Modal token secret", True),
    ),
    "lambda": (
        ("LAMBDA_REGION", "Lambda MicroVM region", False),
        ("LAMBDA_IMAGE", "Lambda MicroVM image ARN", False),
        ("LAMBDA_IMAGE_VERSION", "Pinned Lambda MicroVM image version", False),
        ("LAMBDA_CHECKPOINT_BUCKET", "Private S3 checkpoint bucket", False),
        ("LAMBDA_CHECKPOINT_PREFIX", "Installation checkpoint prefix", False),
    ),
}


def prompt(label: str, default: str, *, secret: bool = False) -> str:
    suffix = " [set; Enter keeps it]" if secret and default else f" [{default}]" if default else ""
    value = getpass.getpass(label + suffix + ": ") if secret else input(label + suffix + ": ")
    return value if value else default


def choice(label: str, options: tuple[str, ...], default: str) -> str:
    while True:
        value = prompt(f"{label} ({'/'.join(options)})", default)
        if value in options:
            return value
        print("Choose " + " or ".join(options) + ".")


def prepare(
    environment: Mapping[str, str], *, image: str, temporal: str, secrets_from_env: bool, local: bool = False,
) -> tuple[dict[str, str], dict | None]:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/@:-]*", image):
        raise InstallationError("Select the image supplied with the release bundle.")
    if local:
        temporal = "bundled"
    if temporal not in {"external", "bundled"}:
        raise InstallationError("Choose external or bundled Temporal.")
    values = {name: environment.get(name, default) for name, default in DEFAULTS.items()}
    values.update(MOYAI_IMAGE=image, MOYAI_TEMPORAL_MODE=temporal)
    if "MOYAI_INSTALL_TOPOLOGY" in environment:
        # Carried only so that asking for the retired single-container layout is refused, not ignored.
        values["MOYAI_INSTALL_TOPOLOGY"] = environment["MOYAI_INSTALL_TOPOLOGY"]
    name = values["MOYAI_INSTALLATION_ID"]
    values["COMPOSE_PROJECT_NAME"] = environment.get("COMPOSE_PROJECT_NAME") or f"moyai-{name}"
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", values["COMPOSE_PROJECT_NAME"]):
        raise InstallationError("COMPOSE_PROJECT_NAME must contain lowercase letters, digits, underscores or hyphens.")
    if not values["MOYAI_PORT"].isdigit() or not 1 <= int(values["MOYAI_PORT"]) <= 65535:
        raise InstallationError("MOYAI_PORT must be a valid TCP port.")
    files = ["compose.split.yaml"]
    generated_temporal_password = False
    if temporal == "bundled":
        files.append("compose.temporal.yaml")
        if not values["MOYAI_TEMPORAL_DATABASE_PASSWORD"]:
            values["MOYAI_TEMPORAL_DATABASE_PASSWORD"] = secrets.token_hex(24)
            generated_temporal_password = True
        if not re.fullmatch(r"[A-Za-z0-9_-]+", values["MOYAI_TEMPORAL_DATABASE_PASSWORD"]):
            raise InstallationError("Use letters, digits, underscores or hyphens for MOYAI_TEMPORAL_DATABASE_PASSWORD.")
        values.update(TEMPORAL_ADDRESS="", TEMPORAL_TLS="false", TEMPORAL_API_KEY="")
    bundled: dict[str, str] = {}
    if local:
        # A trial on one machine: the database and bucket run beside Moyai, and the roles reach the
        # broker through the proxy, because a localhost URL names each container itself.
        password = values["MOYAI_TEMPORAL_DATABASE_PASSWORD"]
        bundled = {
            "MOYAI_DATABASE_URL": f"postgresql://moyai:{password}@database:5432/moyai",
            "OBJECT_STORAGE_BUCKET": "moyai", "OBJECT_STORAGE_ENDPOINT": "http://storage:8333",
            "OBJECT_STORAGE_ACCESS_KEY_ID": "moyai", "OBJECT_STORAGE_SECRET_ACCESS_KEY": password,
            "MOYAI_PUBLIC_URL": values["MOYAI_PUBLIC_URL"] or f"http://localhost:{values['MOYAI_PORT']}",
            "MOYAI_BROKER_URL": "http://proxy:8080",
        }
        values.update(bundled)
        files.append("compose.local.yaml")
    if values["TEMPORAL_TLS"] not in {"true", "false"}:
        raise InstallationError("TEMPORAL_TLS must be true or false.")
    for field, value in values.items():
        if any(character in value for character in ("\n", "\r", "\x00")):
            raise InstallationError(f"{field} cannot contain line breaks or NUL characters.")
    configured = configuration({**values, "MOYAI_BUILD_SHA": build_revision(environment)}, None)
    from app.public_url import base_path
    values["MOYAI_BASE_PATH"] = base_path(configured["MOYAI_PUBLIC_URL"])
    # Initialization generates and retains missing keys; these are only for offline validation.
    deployment_checks.validate(configuration(configured, new_state(values, configured)))
    overlay = None
    if secrets_from_env:
        services = ["setup", "coordinator", "broker", "worker", "api", "activate"]
        if temporal == "bundled":
            services.append("temporal-namespace")
        forwarded = [field for field in SECRETS if field != "MOYAI_TEMPORAL_DATABASE_PASSWORD" and field not in bundled]
        overlay = {"services": {
            service: {"environment": dict.fromkeys(forwarded)} for service in services
        }}
        files.append(ENVIRONMENT_FILE)
        values = {
            field: value for field, value in values.items()
            if field not in SECRETS or field in bundled
            or field == "MOYAI_TEMPORAL_DATABASE_PASSWORD" and (generated_temporal_password or local)
        }
    values["COMPOSE_FILE"] = ":".join(files)
    values["COMPOSE_PATH_SEPARATOR"] = ":"
    return values, overlay


def write_configuration(directory: Path, values: dict[str, str], overlay: dict | None) -> None:
    """Publish complete files exclusively; an existing installation is never overwritten."""
    targets = {".env": "".join(f"{field}={value}\n" for field, value in values.items())}
    if overlay is not None:
        targets = {ENVIRONMENT_FILE: json.dumps(overlay, indent=2) + "\n", **targets}
    if any((directory / name).exists() or (directory / name).is_symlink() for name in (".env", ENVIRONMENT_FILE)):
        raise InstallationError("Configuration already exists. Edit it explicitly; use the upgrade procedure for a new image.")
    planned: dict[Path, tuple[int, int]] = {}

    def owned(path: Path) -> bool:
        try:
            stat = path.lstat()
            return planned.get(path) == (stat.st_dev, stat.st_ino)
        except FileNotFoundError:
            return False

    try:
        for name, content in targets.items():
            descriptor, temporary = tempfile.mkstemp(prefix=".moyai-config-", dir=directory)
            try:
                with os.fdopen(descriptor, "w") as handle:
                    handle.write(content)
                    handle.flush()
                    os.fsync(handle.fileno())
                target = directory / name
                stat = Path(temporary).stat()
                planned[target] = stat.st_dev, stat.st_ino
                os.link(temporary, target)  # Fails rather than replacing a concurrently created file.
            finally:
                Path(temporary).unlink(missing_ok=True)
    finally:
        # An interrupt may arrive immediately after link() succeeds. Observe
        # ownership on disk rather than treating a lost acknowledgement as failure.
        if not owned(directory / ".env"):
            for path in planned:
                if owned(path):
                    path.unlink()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path.cwd())
    parser.add_argument("--image", required=True)
    # Accepted so that scripts written when there was a choice keep working.
    parser.add_argument("--topology", choices=["split"], help=argparse.SUPPRESS)
    parser.add_argument("--temporal", choices=["external", "bundled"])
    parser.add_argument("--local", action="store_true", help="Run the database, storage and Temporal beside Moyai.")
    parser.add_argument("--from-env", action="store_true", help="Use exported settings without prompting.")
    parser.add_argument("--secrets-from-env", action="store_true", help="Keep credentials in the invoking environment.")
    args = parser.parse_args()
    try:
        directory = args.directory.resolve(strict=True)
        if (directory / ".env").exists() or (directory / ".env").is_symlink():
            raise InstallationError("Configuration already exists. It has not been changed.")
        metadata = directory / "release.json"
        if metadata.exists():
            release = json.loads(metadata.read_text())
            if (
                not isinstance(release, dict) or release.get("image") != args.image
                or release.get("revision") != build_revision(os.environ)
            ):
                raise InstallationError("The image and installation bundle do not describe the same release.")
        values = {field: os.environ.get(field, default) for field, default in DEFAULTS.items()}
        local = args.local or os.environ.get("MOYAI_LOCAL") == "true"
        temporal = "bundled" if local else args.temporal or (
            os.environ.get("MOYAI_TEMPORAL_MODE", "external") if args.from_env
            else choice("Temporal", ("bundled", "external"), "bundled")
        )
        if not args.from_env:
            values["SANDBOX_PROVIDER"] = choice("Sandbox provider", ("modal", "lambda"), values["SANDBOX_PROVIDER"])
            for field, label, hidden in (*PROMPTS, *SANDBOX_PROMPTS[values["SANDBOX_PROVIDER"]]):
                if not (args.secrets_from_env and field in SECRETS):
                    values[field] = prompt(label, values[field], secret=hidden)
            if temporal == "external":
                for field, label in (
                    ("TEMPORAL_ADDRESS", "Temporal address (host:port)"),
                    ("TEMPORAL_NAMESPACE", "Existing Temporal namespace"),
                ):
                    values[field] = prompt(label, values[field])
                values["TEMPORAL_TLS"] = choice("Temporal TLS", ("true", "false"), values["TEMPORAL_TLS"])
                if not args.secrets_from_env:
                    values["TEMPORAL_API_KEY"] = prompt("Temporal API key (blank if not required)",
                                                       values["TEMPORAL_API_KEY"], secret=True)
        values.update(
            MOYAI_BUILD_SHA=build_revision(os.environ),
            COMPOSE_PROJECT_NAME=os.environ.get("COMPOSE_PROJECT_NAME", ""),
            **{name: os.environ[name] for name in ("MOYAI_INSTALL_TOPOLOGY",) if name in os.environ},
        )
        configured, overlay = prepare(values, image=args.image, temporal=temporal,
                                      secrets_from_env=args.secrets_from_env, local=local)
        write_configuration(directory, configured, overlay)
    except InstallationError as error:
        parser.exit(1, str(error) + "\n")
    except OSError:
        parser.exit(1, "Configuration could not be saved. Check the bundle and directory permissions.\n")
    except (ValueError, TypeError):
        parser.exit(1, "Configuration is invalid. Check the required settings and bundle metadata.\n")
    except (EOFError, KeyboardInterrupt):
        parser.exit(1, "Configuration interrupted. Check for .env before retrying.\n")
    print("Configuration saved with private permissions. Run: sh moyai.sh up")
    if args.secrets_from_env:
        print("Keep the required credentials exported when running the package.")


if __name__ == "__main__":
    main()

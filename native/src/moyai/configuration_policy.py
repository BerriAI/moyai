"""Safe configuration checks shared by installed application entrypoints.

The policy contains names and classifications only. It never stores a resolved
environment, credentials or a second copy of deployment authority.
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from functools import lru_cache
from importlib.resources import files

type ConfigScalar = str | bool | int | float


class ConfigurationPolicyError(ValueError):
    """Names-only diagnostic suitable for operator output."""


@lru_cache(maxsize=1)
def policy() -> dict:
    return json.loads(files("moyai").joinpath("configuration-policy.json").read_text())


def _scalar(value: ConfigScalar) -> str:
    return str(value).lower() if isinstance(value, bool) else str(value)


def _normalized(environment: Mapping[str, ConfigScalar]) -> dict[str, str]:
    normalized: dict[str, str] = {}
    for name, value in environment.items():
        if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name):
            raise ConfigurationPolicyError("Configuration keys must be environment variable names.")
        if not isinstance(value, (str, bool, int, float)):
            raise ConfigurationPolicyError(f"{name} must be a scalar configuration value.")
        key, text = name.upper(), _scalar(value)
        if key in normalized and normalized[key] != text:
            raise ConfigurationPolicyError(f"Conflicting case variants of {key}.")
        normalized[key] = text
    return normalized


def _validate_authority(
    raw: Mapping[str, ConfigScalar], normalized: Mapping[str, str],
    authority: Mapping[str, ConfigScalar], *, canonical_override: bool,
) -> None:
    expected = _normalized(authority)
    for field in (*policy()["fields"], *policy()["inputs"]):
        names = field["names"]
        owned = [name for name in names if name in expected]
        if not owned:
            continue
        # A consumer can accept several aliases. The actual generated keys own
        # those values; ordinary fields absent from authority keep their normal
        # Settings alias precedence.
        targets = {expected[name] for name in owned}
        if len(targets) != 1:
            raise ConfigurationPolicyError(f"Conflicting authority for {', '.join(owned)}.")
        target = next(iter(targets))
        for name in names:
            if name not in normalized:
                continue
            # Helm/installer historically overwrite these exact canonical keys.
            # A differently cased spelling is another input and cannot bypass it.
            if canonical_override and name in authority and name in raw:
                continue
            if normalized[name] != target:
                raise ConfigurationPolicyError(f"{name} conflicts with authoritative {owned[0]}.")


def validate_chart_config(
    user_config: Mapping[str, ConfigScalar], generated_env: Mapping[str, ConfigScalar],
) -> None:
    normalized = _normalized(user_config)
    credentials = {
        name for item in (*policy()["fields"], *policy()["inputs"])
        if item["kind"] == "credential" for name in item["names"]
    }
    if forbidden := sorted(credentials.intersection(normalized)):
        raise ConfigurationPolicyError(f"Use a Secret for credential configuration: {', '.join(forbidden)}.")
    _validate_authority(user_config, normalized, generated_env, canonical_override=True)


def validate_install_environment(
    raw_env: Mapping[str, str], resolved_authority: Mapping[str, str] | None = None,
) -> None:
    """Validate before Settings lowercases inputs or an installer merges values.

    Secret credentials are allowed here. The caller supplies only the keys that
    it actually owns, rather than its entire resolved environment.
    """
    normalized = _normalized(raw_env)
    if resolved_authority is not None:
        _validate_authority(raw_env, normalized, resolved_authority, canonical_override=True)

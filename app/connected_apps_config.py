"""One configuration contract for canonical and native connected-app runtimes."""

from __future__ import annotations

from pathlib import Path
from typing import Literal, Self
from urllib.parse import urlsplit

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings


class ConnectedAppSettings(BaseSettings):
    gateway_connection_mode: Literal["legacy", "connected"] = Field(
        default="legacy", validation_alias="MOYAI_GATEWAY_CONNECTION_MODE",
    )
    gateway_connection_base_url: str = Field(default="", validation_alias="MOYAI_GATEWAY_CONNECTION_BASE_URL")
    gateway_connection_client_id: str = Field(
        default="", max_length=200, pattern=r"^[A-Za-z0-9_.:-]*$",
        validation_alias="MOYAI_GATEWAY_CONNECTION_CLIENT_ID",
    )
    gateway_connection_allow_personal: bool = Field(
        default=False, validation_alias="MOYAI_GATEWAY_CONNECTION_ALLOW_PERSONAL",
    )
    gateway_connection_qualification: Literal["disabled", "local"] = Field(
        default="disabled", validation_alias="MOYAI_GATEWAY_CONNECTION_QUALIFICATION",
    )
    gateway_connection_key_source: Literal["persistentFile", "existingSecret"] = Field(
        default="persistentFile", validation_alias="MOYAI_GATEWAY_CONNECTION_KEY_SOURCE",
    )
    gateway_connection_key_file: Path | None = Field(
        default=None, validation_alias="MOYAI_GATEWAY_CONNECTION_KEY_FILE",
    )
    gateway_connection_ca_bundle: Path | None = Field(
        default=None, validation_alias="MOYAI_GATEWAY_CONNECTION_CA_BUNDLE",
    )

    @model_validator(mode="after")
    def connected_configuration(self) -> Self:
        if self.gateway_connection_qualification == "local":
            if self.gateway_connection_mode != "connected" or any(
                urlsplit(value).hostname not in {"localhost", "127.0.0.1", "::1"}
                for value in (self.gateway_connection_base_url, getattr(self, "public_url", ""))
            ):
                raise ValueError("Gateway qualification requires explicit connected mode and loopback application URLs.")
        if self.gateway_connection_mode == "legacy":
            if self.gateway_connection_base_url or self.gateway_connection_client_id:
                raise ValueError("Gateway connection settings require connected mode.")
            return self
        value = self.gateway_connection_base_url
        parsed = urlsplit(value)
        from .public_url import base_path

        if (
            parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
            or parsed.password is not None or parsed.query or parsed.fragment
            or "\\" in value or any(ord(char) <= 32 or ord(char) >= 127 for char in value)
        ):
            raise ValueError("The connected Gateway requires a canonical HTTPS URL.")
        _ = parsed.port
        base_path(value)
        if self.gateway_connection_key_source == "existingSecret" and self.gateway_connection_key_file is None:
            raise ValueError("An external Gateway keystore requires its read-only file path.")
        if self.gateway_connection_key_source == "persistentFile" and self.gateway_connection_key_file is not None:
            raise ValueError("The persistent Gateway keystore uses the installation data directory.")
        return self

    @property
    def connected_gateway(self) -> bool:
        return self.gateway_connection_mode == "connected"


def connected_environment(values: dict[str, str]) -> dict[str, str]:
    """Explicit snapshot adapter; do not read ambient environment in deployment checks."""
    return {
        field: values[item.validation_alias]
        for field, item in ConnectedAppSettings.model_fields.items()
        if isinstance(item.validation_alias, str) and item.validation_alias in values
    }

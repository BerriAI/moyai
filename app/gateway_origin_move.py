"""One explicit relocation of the same sign-in authority and installation."""

from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, field_validator


class GatewayOriginMove(BaseModel):
    """Operator assertion that the same Gateway and user directory moved to new HTTPS origins."""

    model_config = ConfigDict(extra="forbid", frozen=True, hide_input_in_errors=True)

    previous_public_url: str
    public_url: str
    previous_issuer: str
    issuer: str
    gateway: str

    @field_validator("previous_public_url", "public_url", "previous_issuer", "issuer", "gateway")
    @classmethod
    def https_origin(cls, value: str) -> str:
        parsed = urlsplit(value)
        if (
            not parsed.hostname or parsed.username is not None or parsed.port == 0
            or value != f"https://{parsed.netloc}" or "\\" in value
            or any(c.isspace() or not c.isprintable() for c in value)
        ):
            raise ValueError("Gateway moves require exact HTTPS origins.")
        return value

    def check(self, public_url: str, gateway_url: str, enabled: bool) -> None:
        if (
            not enabled or self.issuer == self.previous_issuer or self.public_url != public_url.rstrip("/")
            or gateway_url.rstrip("/") not in {self.gateway, self.gateway + "/v1"}
        ):
            raise ValueError("A Gateway move must pin the public URL, configured sign-in gateway and new issuer.")

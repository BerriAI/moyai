"""Persistent ES256 keys and RFC 9449 / RFC 7523 / RFC 10070 proof creation.

Key creation is an installation operation. Runtime readers never regenerate a
missing or corrupt key, because that would silently change installation identity.
"""

from __future__ import annotations

import base64
import hashlib
import json
import secrets
import stat
import time
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit
from uuid import UUID

import jwt
from cryptography.hazmat.primitives.asymmetric import ec
from jwt.algorithms import ECAlgorithm

from ..deployment_config import InstallationError, read_private_json, write_private_json
from .contracts import PublicKey, RegistrationBundle, canonical_base


def digest(value: bytes) -> str:
    return base64.urlsafe_b64encode(hashlib.sha256(value).digest()).rstrip(b"=").decode("ascii")


def public_key(key: ec.EllipticCurvePrivateKey) -> PublicKey:
    return PublicKey.model_validate(json.loads(ECAlgorithm.to_jwk(key.public_key())))


def thumbprint(key: ec.EllipticCurvePrivateKey) -> str:
    return digest(json.dumps(public_key(key).model_dump(), sort_keys=True, separators=(",", ":")).encode())


def _private_key(value: object) -> ec.EllipticCurvePrivateKey:
    if not isinstance(value, dict) or set(value) != {"kty", "crv", "x", "y", "d"}:
        raise ValueError("Invalid private key record.")
    if value["kty"] != "EC" or value["crv"] != "P-256":
        raise ValueError("An ES256 key is required.")
    key = ECAlgorithm.from_jwk(value)
    if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(key.curve, ec.SECP256R1):
        raise TypeError("An ES256 private key is required.")
    # Reject inconsistent stored coordinates instead of silently accepting d.
    if public_key(key).model_dump() != {name: value[name] for name in ("kty", "crv", "x", "y")}:
        raise ValueError("Private and public key components disagree.")
    return key


@dataclass(frozen=True, repr=False)
class InstallationKeys:
    installation_id: UUID
    client_auth: ec.EllipticCurvePrivateKey = field(repr=False)
    dpop: ec.EllipticCurvePrivateKey = field(repr=False)

    @classmethod
    def read(cls, path: Path, expected_id: UUID, *, projected_secret: bool = False) -> InstallationKeys:
        try:
            if path.parent.resolve() != path.parent.absolute() or (
                not projected_secret and path.parent.stat().st_mode & 0o077
            ):
                raise ValueError
            value = read_private_json(path)
            if (
                set(value) != {"version", "installation_id", "client_auth", "dpop"}
                or type(value["version"]) is not int or value["version"] != 1
            ):
                raise ValueError
            if UUID(value["installation_id"]) != expected_id:
                raise ValueError
            keys = cls(expected_id, _private_key(value["client_auth"]), _private_key(value["dpop"]))
            if thumbprint(keys.client_auth) == thumbprint(keys.dpop):
                raise ValueError
            return keys
        except (OSError, ValueError, TypeError, KeyError):
            raise InstallationError("Restore the original protected Gateway keystore; it is missing or invalid.") from None

    @classmethod
    def create(cls, path: Path, installation_id: UUID) -> InstallationKeys:
        """Call under the installation lock; existing identities are never replaced."""
        if path.exists() or path.is_symlink():
            return cls.read(path, installation_id)
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        directory = path.parent.lstat()
        if not stat.S_ISDIR(directory.st_mode) or directory.st_mode & 0o077:
            raise InstallationError("The Gateway keystore directory must be private (0700).")
        # Reject ancestor symlinks as well as a linked final file.
        if path.parent.resolve() != path.parent.absolute():
            raise InstallationError("The Gateway keystore directory cannot contain symlinks.")
        keys = cls(installation_id, ec.generate_private_key(ec.SECP256R1()), ec.generate_private_key(ec.SECP256R1()))
        value = {
            "version": 1, "installation_id": str(installation_id),
            "client_auth": json.loads(ECAlgorithm.to_jwk(keys.client_auth)),
            "dpop": json.loads(ECAlgorithm.to_jwk(keys.dpop)),
        }
        try:
            write_private_json(path, value, replace=False)
        except FileExistsError:
            # A competing initializer may win; always reload the durable winner.
            return cls.read(path, installation_id)
        return keys

    def registration(self, redirect_uri: str) -> RegistrationBundle:
        canonical_base(redirect_uri)
        return RegistrationBundle(
            installation_id=self.installation_id, redirect_uri=redirect_uri,
            client_auth_jwk=public_key(self.client_auth), client_auth_jkt=thumbprint(self.client_auth),
            dpop_jwk=public_key(self.dpop), dpop_jkt=thumbprint(self.dpop),
        )

    def proof(
        self, method: str, url: str, *, access_token: str | None = None,
        nonce: str | None = None, now: int | None = None,
    ) -> str:
        parsed = urlsplit(url)
        target = urlunsplit((parsed.scheme, parsed.netloc, parsed.path or "/", "", ""))
        if (
            parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
            or parsed.password is not None or "\\" in url
            or any(ord(char) <= 32 or ord(char) >= 127 for char in url)
        ):
            raise ValueError("DPoP requires a canonical HTTPS target.")
        claims: dict[str, str | int] = {
            "jti": secrets.token_urlsafe(32), "htm": method.upper(), "htu": target,
            "iat": int(time.time()) if now is None else now,
        }
        if access_token is not None:
            claims["ath"] = digest(access_token.encode("ascii"))
        if nonce is not None:
            claims["nonce"] = nonce
        return jwt.encode(
            claims, self.dpop, algorithm="ES256",
            headers={"typ": "dpop+jwt", "jwk": public_key(self.dpop).model_dump()},
        )

    def client_assertion(self, client_id: str, issuer: str, *, now: int | None = None) -> str:
        issued = int(time.time()) if now is None else now
        return jwt.encode(
            {"iss": client_id, "sub": client_id, "aud": canonical_base(issuer), "iat": issued,
             "exp": issued + 60, "jti": secrets.token_urlsafe(32)},
            self.client_auth, algorithm="ES256",
            headers={"typ": "client-authentication+jwt", "kid": thumbprint(self.client_auth)},
        )

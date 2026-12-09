"""User authentication and encrypted application records; no agent-owned authority."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
from typing import Any

from cryptography.fernet import Fernet
from itsdangerous import Serializer, URLSafeTimedSerializer


def password_hash(password: str) -> str:
    if len(password) < 12:
        raise ValueError("Use a password of at least 12 characters.")
    salt = secrets.token_hex(16)
    digest = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1).hex()
    return f"scrypt:{salt}:{digest}"


def check_password(password: str, encoded: str) -> bool:
    try:
        algorithm, salt, expected = encoded.split(":")
        if algorithm != "scrypt":
            return False
        actual = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1).hex()
        return hmac.compare_digest(actual, expected)
    except (ValueError, TypeError):
        return False


class Security:
    def __init__(self, key: bytes):
        self.cipher = Fernet(key)
        self.signer = URLSafeTimedSerializer(key, salt="moyai-session-v1")
        # Uncompressed, self-contained snapshots: verify before parsing, with
        # no expiration or stored bearer credential. Separate from sign-in.
        self.template_links = Serializer(
            key, salt="moyai-bot-template-v1", signer_kwargs={"digest_method": hashlib.sha256},
            serializer_kwargs={"ensure_ascii": False, "separators": (",", ":")},
        )
        self.object_key = hmac.digest(key, b"moyai-object-identity-v1", "sha256")
        # What a session computer holds for one turn. Its own key, because seal() also encrypts words a person chose.
        self.turn_keys = Fernet(base64.urlsafe_b64encode(hmac.digest(key, b"moyai-cli-turn-key-v1", "sha256")))

    def object_id(self, data: bytes) -> str:
        """Stable private references without exposing plaintext content hashes."""
        return hmac.digest(self.object_key, data, "sha256").hex()

    def seal(self, value: bytes | str | dict[str, Any] | list[Any]) -> str:
        if isinstance(value, str):
            raw = value.encode()
        elif isinstance(value, bytes):
            raw = value
        else:
            raw = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
        return self.cipher.encrypt(raw).decode()

    def unseal(self, value: str) -> bytes:
        return self.cipher.decrypt(value.encode())


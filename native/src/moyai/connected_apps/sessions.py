"""Canonical Gateway accounts, single-use browser transactions and login tombstones."""

from __future__ import annotations

import hashlib
import re
import secrets
import time
from dataclasses import dataclass, field
from uuid import UUID

from fastapi import HTTPException
from pydantic import SecretStr
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from ..models import now
from ..security import Security
from .contracts import LOGIN_TRANSACTION_SECONDS, Binding, GatewayIdentity
from .models import GatewayCredential
from .repository import GrantRepository, GrantRevoked


def secret_hash(value: str) -> str:
    return hashlib.sha256(("moyai-gateway-browser-v1:" + value).encode()).hexdigest()


@dataclass(frozen=True)
class BrowserTransaction:
    verifier: SecretStr = field(repr=False)
    return_path: str
    expected_user_id: str | None
    previous_session_id: str | None


class SessionAuthority:
    def __init__(self, schema: str, security: Security | None = None):
        if re.fullmatch(r"[a-z][a-z0-9_]{0,62}", schema) is None:
            raise ValueError("Invalid canonical identity schema.")
        self.schema, self.security = schema, security

    def table(self, name: str) -> str:
        return f'"{self.schema}"."{name}"'

    async def writer(self, db: AsyncSession) -> None:
        """Use the canonical account writer fence before native credential locks."""
        if db.get_bind().dialect.name != "postgresql":
            raise RuntimeError("Gateway sessions require canonical PostgreSQL authority.")
        await db.execute(text(
            "SELECT pg_advisory_xact_lock(726941,CAST(CAST(:schema AS regnamespace) AS oid)::int)"
        ), {"schema": self.schema})

    async def begin(
        self, db: AsyncSession, *, return_path: str, expected_user_id: str | None = None,
        previous_session_id: str | None = None,
    ) -> tuple[str, str, str]:
        if self.security is None:
            raise RuntimeError("Browser transactions require the installation encryption key.")
        await self.writer(db)
        if (
            not return_path.startswith("/") or return_path.startswith("//") or "\\" in return_path
            or any(ord(char) <= 32 or ord(char) >= 127 for char in return_path)
            or "#" in return_path or "?" in return_path or "%" in return_path
        ):
            raise HTTPException(422, "Use a local return path.")
        state, browser, verifier = (secrets.token_urlsafe(32) for _ in range(3))
        await db.execute(text(
            f"INSERT INTO {self.table('gateway_login_transactions')} "
            "(state_hash,browser_hash,verifier_ciphertext,return_path,expires_at,expected_user_id,previous_session_id) "
            "VALUES (:state,:browser,:verifier,:return_path,:expires,:expected,:previous)"
        ), {
            "state": secret_hash(state), "browser": secret_hash(browser),
            "verifier": self.security.seal(verifier), "return_path": return_path,
            "expires": int(time.time()) + LOGIN_TRANSACTION_SECONDS,
            "expected": expected_user_id, "previous": previous_session_id,
        })
        return state, browser, verifier

    async def consume(self, db: AsyncSession, state: str, browser: str) -> BrowserTransaction:
        if self.security is None:
            raise RuntimeError("Browser transactions require the installation encryption key.")
        await self.writer(db)
        if not state or not browser or len(state) > 100 or len(browser) > 100:
            raise HTTPException(400, "This sign-in transaction is invalid or expired.")
        # Delete and return is the replay fence. A failed callback is not reusable.
        row = (await db.execute(text(
            f"DELETE FROM {self.table('gateway_login_transactions')} "
            "WHERE state_hash=:state AND browser_hash=:browser AND expires_at>:now "
            "RETURNING verifier_ciphertext,return_path,expected_user_id,previous_session_id"
        ), {"state": secret_hash(state), "browser": secret_hash(browser), "now": int(time.time())})).mappings().first()
        if row is None:
            raise HTTPException(400, "This sign-in transaction is invalid or expired.")
        return BrowserTransaction(
            SecretStr(self.security.unseal(row["verifier_ciphertext"]).decode()),
            row["return_path"], row["expected_user_id"], row["previous_session_id"],
        )

    async def expire_transactions(self, db: AsyncSession) -> None:
        """Bound cleanup work; expired PKCE material serves no audit purpose."""
        table = self.table("gateway_login_transactions")
        await db.execute(text(
            f"DELETE FROM {table} WHERE state_hash IN ("
            f"SELECT state_hash FROM {table} WHERE expires_at<=:now "
            "ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED)"
        ), {"now": int(time.time())})

    async def activate(
        self, db: AsyncSession, login_id: UUID, identity: GatewayIdentity, transaction: BrowserTransaction,
        *, allow_personal: bool,
    ) -> tuple[str, Binding]:
        await self.writer(db)
        if identity.context_kind == "personal" and not allow_personal:
            raise HTTPException(403, "This Moyai installation requires a selected Gateway team.")
        record = await db.get(GatewayCredential, str(login_id), with_for_update=True)
        if (
            record is None or record.status != "pending" or record.pending_until <= time.time()
            or record.grant_expires_at <= time.time()
            or GatewayIdentity.model_validate_json(record.identity) != identity
        ):
            raise GrantRevoked()
        user_id = f"gateway:{identity.gateway_instance_id}:{identity.sub}"
        if transaction.expected_user_id is not None and transaction.expected_user_id != user_id:
            raise HTTPException(403, "Switch teams using the same Gateway account.")
        timestamp = now()
        await db.execute(text(
            f"INSERT INTO {self.table('users')} (id,kind,email,name,created_at,updated_at) "
            "VALUES (:id,'gateway','',:name,:now,:now) ON CONFLICT(id) DO NOTHING"
        ), {"id": user_id, "name": identity.display_name or "Gateway user", "now": timestamp})
        account = (await db.execute(text(
            f"SELECT kind FROM {self.table('users')} WHERE id=:id"
        ), {"id": user_id})).scalar_one()
        if account != "gateway":
            raise HTTPException(409, "The Gateway identity conflicts with an existing account.")
        await db.execute(text(
            f"INSERT INTO {self.table('gateway_identities')} (gateway_instance_id,subject,user_id) "
            "VALUES (:gateway,:subject,:id) ON CONFLICT(gateway_instance_id,subject) DO NOTHING"
        ), {"gateway": str(identity.gateway_instance_id), "subject": str(identity.sub), "id": user_id})
        bound = (await db.execute(text(
            f"SELECT user_id FROM {self.table('gateway_identities')} "
            "WHERE gateway_instance_id=:gateway AND subject=:subject"
        ), {"gateway": str(identity.gateway_instance_id), "subject": str(identity.sub)})).scalar_one()
        if bound != user_id:
            raise HTTPException(409, "The Gateway account mapping requires review.")
        await db.execute(text(
            f"INSERT INTO {self.table('account_roles')} (user_id,role,revision,updated_by,updated_at) "
            "VALUES (:id,'member',0,'gateway-login',:now) ON CONFLICT(user_id) DO NOTHING"
        ), {"id": user_id, "now": timestamp})
        await db.execute(text(
            f"INSERT INTO {self.table('gateway_login_sessions')} "
            "(id,user_id,gateway_instance_id,subject,grant_id,context_id,expires_at,revision,revoked_at) "
            "VALUES (:id,:user,:gateway,:subject,:grant,:context,:expires,1,NULL)"
        ), {
            "id": str(login_id), "user": user_id, "gateway": str(identity.gateway_instance_id),
            "subject": str(identity.sub), "grant": str(identity.grant_id), "context": identity.context_id,
            "expires": record.grant_expires_at,
        })
        record.status = "active"
        if transaction.previous_session_id is not None:
            await self.logout(db, UUID(transaction.previous_session_id), user_id=user_id)
        return user_id, Binding(session_id=login_id, grant_id=identity.grant_id,
                                context_id=identity.context_id, revision=1)

    async def binding(self, db: AsyncSession, login_id: UUID, *, user_id: str | None = None) -> Binding:
        row = (await db.execute(text(
            f"SELECT user_id,grant_id,context_id,revision,expires_at,revoked_at "
            f"FROM {self.table('gateway_login_sessions')} WHERE id=:id"
        ), {"id": str(login_id)})).mappings().first()
        if (
            row is None or row["revoked_at"] is not None or row["expires_at"] <= time.time()
            or (user_id is not None and row["user_id"] != user_id)
        ):
            raise GrantRevoked()
        return Binding(session_id=login_id, grant_id=UUID(row["grant_id"]),
                       context_id=row["context_id"], revision=row["revision"])

    async def check(self, db: AsyncSession, binding: Binding, *, user_id: str | None = None) -> None:
        current = await self.binding(db, binding.session_id, user_id=user_id)
        if current != binding:
            raise GrantRevoked()

    async def invalidate(self, db: AsyncSession, login_id: UUID) -> None:
        """Call under the canonical writer fence in the revocation transaction."""
        await db.execute(text(
            f"UPDATE {self.table('gateway_login_sessions')} SET revoked_at=:now,revision=revision+1 "
            "WHERE id=:id AND revoked_at IS NULL"
        ), {"id": str(login_id), "now": int(time.time())})

    async def logout(self, db: AsyncSession, login_id: UUID, *, user_id: str) -> None:
        # Same transaction as the broker outbox; cannot acknowledge local logout
        # and lose the only remote-revocation credential.
        await self.writer(db)
        owner = (await db.execute(text(
            f"SELECT user_id FROM {self.table('gateway_login_sessions')} WHERE id=:id"
        ), {"id": str(login_id)})).scalar_one_or_none()
        if owner != user_id:
            raise GrantRevoked()
        await GrantRepository.revoke_in(db, login_id)
        await db.execute(text(
            f"UPDATE {self.table('gateway_login_sessions')} SET revoked_at=:now,revision=revision+1 "
            "WHERE id=:id AND user_id=:user AND revoked_at IS NULL"
        ), {"id": str(login_id), "user": user_id, "now": int(time.time())})

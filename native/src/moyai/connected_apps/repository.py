"""Durable broker grant lifecycle, with no database transaction around network IO."""

from __future__ import annotations

import asyncio
import hmac
import logging
import time
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

from pydantic import SecretStr
from sqlalchemy import or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ..security import Security
from .contracts import Binding, GatewayIdentity, Pairing
from .keys import thumbprint
from .models import GatewayCredential, GatewayPairing
from .protocol import GatewayDenied, GatewayUnavailable, ProtocolClient

SessionCheck = Callable[[AsyncSession, Binding], Awaitable[None]]
log = logging.getLogger(__name__)
if TYPE_CHECKING:
    from .sessions import SessionAuthority


class GrantRevoked(PermissionError):
    def __init__(self):
        super().__init__("This Gateway login ended. Sign in again before starting new work.")


class GrantRepository:
    def __init__(
        self, sessions: async_sessionmaker[AsyncSession], security: Security,
        protocol: ProtocolClient, check_session: SessionCheck, *, authority: SessionAuthority | None = None,
    ):
        self.sessions, self.security = sessions, security
        self.protocol, self.check_session = protocol, check_session
        self.authority = authority

    async def pairing(self) -> Pairing:
        async with self.sessions() as db:
            record = await db.get(GatewayPairing, str(self.protocol.keys.installation_id))
            if record is None:
                raise GatewayUnavailable("Pair this installation with the Gateway first.")
            if (
                record.client_auth_jkt != thumbprint(self.protocol.keys.client_auth)
                or record.dpop_jkt != thumbprint(self.protocol.keys.dpop)
            ):
                raise GatewayUnavailable("The Gateway keys changed; complete the key-rotation procedure.")
            pairing = Pairing.model_validate_json(record.contract)
            self.protocol.validate_pairing(pairing)
            return pairing

    async def pair(self) -> Pairing:
        pairing = await self.protocol.pair()
        async with self.sessions.begin() as db:
            if self.authority is not None:
                await self.authority.writer(db)
            record = await db.get(GatewayPairing, str(pairing.installation_id), with_for_update=True)
            if record is not None:
                previous = Pairing.model_validate_json(record.contract)
                if previous != pairing:
                    raise GatewayUnavailable("The pinned Gateway identity changed; explicit re-pairing is required.")
                if record.dpop_jkt != thumbprint(self.protocol.keys.dpop):
                    # Successful pairing proves Gateway approval of the new
                    # DPoP key. Its versioned contract permanently invalidates
                    # all old-key grants before acknowledging replacement.
                    if self.authority is None:
                        raise GatewayUnavailable("Key rotation requires canonical session authority.")
                    logins = await db.scalars(update(GatewayCredential).where(
                        GatewayCredential.installation_id == str(pairing.installation_id),
                        GatewayCredential.status != "revoked",
                    ).values(
                        status="revoked", revision=GatewayCredential.revision + 1,
                        access_ciphertext="", refresh_ciphertext="", lease_owner="", lease_until=0,
                    ).returning(GatewayCredential.id))
                    for login_id in logins:
                        await self.authority.invalidate(db, UUID(login_id))
                    record.dpop_jkt = thumbprint(self.protocol.keys.dpop)
                    record.revision += 1
                # Pairing verification proves the replacement authentication
                # key is approved. It does not change the DPoP grant binding.
                record.client_auth_jkt = thumbprint(self.protocol.keys.client_auth)
                return previous
            db.add(GatewayPairing(
                installation_id=str(pairing.installation_id), contract=pairing.model_dump_json(exclude_none=True),
                client_auth_jkt=thumbprint(self.protocol.keys.client_auth),
                dpop_jkt=thumbprint(self.protocol.keys.dpop), revision=1,
            ))
        return pairing

    async def redeem(self, *, code: SecretStr, verifier: SecretStr, redirect_uri: str) -> tuple[UUID, GatewayIdentity]:
        pairing = await self.pairing()
        started = int(time.time())
        tokens = await self.protocol.redeem(pairing, code=code, verifier=verifier, redirect_uri=redirect_uri)
        identity_id = uuid4()
        # Persist the only revocation credential before the identity exchange.
        try:
            async with self.sessions.begin() as db:
                db.add(GatewayCredential(
                    id=str(identity_id), installation_id=str(pairing.installation_id), status="pending", revision=1,
                    pending_until=started + 600, identity="", scopes=tokens.scope,
                    access_ciphertext=self.security.seal(tokens.access_token.get_secret_value()),
                    refresh_ciphertext=self.security.seal(tokens.refresh_token.get_secret_value()),
                    access_expires_at=min(started + tokens.expires_in, int(tokens.grant_expires_at.timestamp())),
                    grant_expires_at=int(tokens.grant_expires_at.timestamp()), lease_owner="", lease_until=0,
                    revoke_after=0, revoke_attempts=0,
                ))
        except BaseException:  # noqa: BLE001 - compensate cancellation and uncertain commits before re-raising
            # A failed/uncertain local commit cannot safely activate a login.
            # Attempt remote compensation while we still hold the only secret.
            # If neither authority is reachable, the original expiry is the
            # upper bound; no active browser session has been issued.
            async def compensate() -> None:
                try:
                    await self.protocol.revoke(pairing, tokens.refresh_token)
                except (GatewayDenied, GatewayUnavailable):
                    log.warning("Incomplete Gateway login could not be revoked; no local session was activated.")
            cleanup = asyncio.create_task(compensate())
            try:
                await asyncio.shield(cleanup)
            except asyncio.CancelledError:
                pass
            raise GatewayUnavailable("Could not persist the Gateway login. Start sign-in again.") from None
        try:
            identity = await self.protocol.identity(pairing, tokens)
            async with self.sessions.begin() as db:
                record = await db.get(GatewayCredential, str(identity_id), with_for_update=True)
                if record is None or record.status != "pending" or record.pending_until <= time.time():
                    raise GrantRevoked()
                record.identity = identity.model_dump_json()
            return identity_id, identity
        except BaseException:
            # Cancellation cannot turn an incomplete login into an active session.
            cleanup = asyncio.create_task(self.revoke(identity_id))
            try:
                await asyncio.shield(cleanup)
            except asyncio.CancelledError:
                # The pending record is also a durable expiry/revocation intent.
                pass
            raise

    @staticmethod
    def _match(record: GatewayCredential | None, binding: Binding) -> GatewayCredential:
        if (
            record is None or record.id != str(binding.session_id) or record.status != "active"
            or record.revision != binding.revision or record.grant_expires_at <= time.time()
        ):
            raise GrantRevoked()
        identity = GatewayIdentity.model_validate_json(record.identity)
        if identity.grant_id != binding.grant_id or identity.context_id != binding.context_id:
            raise GrantRevoked()
        return record

    async def current(self, binding: Binding) -> GatewayIdentity:
        async with self.sessions() as db:
            record = self._match(await db.get(GatewayCredential, str(binding.session_id)), binding)
            await self.check_session(db, binding)
            return GatewayIdentity.model_validate_json(record.identity)

    async def validate(self, binding: Binding) -> None:
        """Check remote revocation before a new protected local HTTP operation."""
        original = await self.current(binding)
        pairing = await self.pairing()
        access = await self.access(binding)

        async def authorize() -> None:
            await self.current(binding)

        try:
            current = await self.protocol.identity_access(
                pairing, access, deadline=original.grant_expires_at, authorize=authorize,
            )
            # Logout may have committed while the Gateway response was in flight.
            await self.current(binding)
            if current.model_dump(exclude={"display_name"}) != original.model_dump(exclude={"display_name"}):
                await self.revoke(binding.session_id)
                raise GrantRevoked()
        except GatewayDenied as error:
            if error.status in {401, 403}:
                await self.revoke(binding.session_id)
                raise GrantRevoked() from None
            raise

    async def access(self, binding: Binding) -> SecretStr:
        """Refresh on demand under a lease; a revoked revision can never be revived."""
        pairing = await self.pairing()
        owner = str(uuid4())
        stop = time.monotonic() + 25
        while time.monotonic() < stop:
            refresh: SecretStr | None = None
            deadline = None
            async with self.sessions.begin() as db:
                record = self._match(await db.get(
                    GatewayCredential, str(binding.session_id), with_for_update=True,
                ), binding)
                await self.check_session(db, binding)
                if record.access_expires_at > time.time() + 30:
                    return SecretStr(self.security.unseal(record.access_ciphertext).decode())
                if record.lease_until <= time.time():
                    record.lease_owner, record.lease_until = owner, int(time.time()) + 60
                    refresh = SecretStr(self.security.unseal(record.refresh_ciphertext).decode())
                    # Preserve the issuer's timestamp precision. The integer
                    # local deadline is a conservative expiry check, not a new
                    # OAuth grant deadline.
                    deadline = GatewayIdentity.model_validate_json(record.identity).grant_expires_at
            if refresh is None or deadline is None:
                await asyncio.sleep(0.05)
                continue
            started = int(time.time())
            try:
                tokens = await self.protocol.refresh(pairing, refresh, deadline=deadline)
                async with self.sessions.begin() as db:
                    record = self._match(await db.get(
                        GatewayCredential, str(binding.session_id), with_for_update=True,
                    ), binding)
                    await self.check_session(db, binding)
                    if record.lease_owner != owner or record.lease_until <= time.time():
                        raise GrantRevoked()
                    # Never update the original session deadline or binding revision.
                    record.access_ciphertext = self.security.seal(tokens.access_token.get_secret_value())
                    record.access_expires_at = min(
                        started + tokens.expires_in, record.grant_expires_at,
                        int(tokens.grant_expires_at.timestamp()),
                    )
                    record.lease_owner, record.lease_until = "", 0
                return tokens.access_token
            except GatewayDenied as error:
                if error.status in {400, 401, 403}:
                    await self.revoke(binding.session_id)
                    raise GrantRevoked() from None
                raise
            finally:
                async with self.sessions.begin() as db:
                    record = await db.get(GatewayCredential, str(binding.session_id), with_for_update=True)
                    if record is not None and record.lease_owner == owner:
                        record.lease_owner, record.lease_until = "", 0
        raise GatewayUnavailable("A Gateway credential refresh is already in progress. Try again shortly.")

    @staticmethod
    async def revoke_in(db: AsyncSession, identity_id: UUID) -> None:
        record = await db.get(GatewayCredential, str(identity_id), with_for_update=True)
        if record is not None and record.status not in {"revoking", "revoked"}:
            record.status = "revoking"
            record.revision += 1
            record.lease_owner, record.lease_until, record.revoke_after = "", 0, 0

    async def revoke(self, identity_id: UUID) -> None:
        async with self.sessions.begin() as db:
            if self.authority is not None:
                await self.authority.writer(db)
            await self.revoke_in(db, identity_id)
            if self.authority is not None:
                await self.authority.invalidate(db, identity_id)

    async def drain_revocations(self, *, limit: int = 20) -> int:
        """One bounded outbox batch. Remote failure never restores local authority."""
        pairing = await self.pairing()
        completed = 0
        for _ in range(limit):
            owner = str(uuid4())
            async with self.sessions.begin() as db:
                record = await db.scalar(select(GatewayCredential).where(
                    GatewayCredential.installation_id == str(pairing.installation_id),
                    GatewayCredential.status != "revoked",
                    GatewayCredential.revoke_after <= int(time.time()),
                    GatewayCredential.lease_until <= int(time.time()),
                    or_(
                        GatewayCredential.status == "revoking",
                        (GatewayCredential.status == "pending")
                        & (GatewayCredential.pending_until <= int(time.time())),
                        GatewayCredential.grant_expires_at <= int(time.time()),
                    ),
                ).order_by(GatewayCredential.revoke_after, GatewayCredential.id)
                  .with_for_update(skip_locked=True).limit(1))
                if record is None:
                    break
                identity_id = record.id
                if record.status != "revoking":
                    record.status, record.revision = "revoking", record.revision + 1
                record.lease_owner, record.lease_until = owner, int(time.time()) + 60
                refresh = SecretStr(self.security.unseal(record.refresh_ciphertext).decode())
                expired = record.grant_expires_at <= time.time()
            success = expired
            try:
                if not expired:
                    await self.protocol.revoke(pairing, refresh)
                success = True
            except (GatewayDenied, GatewayUnavailable):
                pass
            async with self.sessions.begin() as db:
                record = await db.get(GatewayCredential, identity_id, with_for_update=True)
                if record is None or not hmac.compare_digest(record.lease_owner, owner):
                    continue
                record.lease_owner, record.lease_until = "", 0
                if success:
                    record.status, record.access_ciphertext, record.refresh_ciphertext = "revoked", "", ""
                    completed += 1
                else:
                    record.revoke_attempts += 1
                    record.revoke_after = int(time.time()) + min(300, 2 ** min(record.revoke_attempts, 8))
        return completed

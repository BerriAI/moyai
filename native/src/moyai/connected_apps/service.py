"""Connected-app orchestration at the API/broker boundary.

Only the broker constructs a ProtocolClient or decrypts Gateway credentials.
Internal calls bind their exact operation, body and authority. Code redemption
also consumes the durable browser transaction, so a replay cannot activate a
second session. Resource writes use the existing execution/effect ledgers.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
from typing import TYPE_CHECKING, Any, Literal

import httpx2 as httpx
from fastapi import HTTPException
from itsdangerous import BadSignature, URLSafeTimedSerializer
from pydantic import Field, SecretStr, TypeAdapter
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..product_identity import ProductGrant
from .contracts import Binding, Contract, Pairing, canonical_base
from .keys import InstallationKeys
from .protocol import GatewayDenied, GatewayUnavailable, ProtocolClient
from .repository import GrantRepository, GrantRevoked
from .sessions import SessionAuthority

if TYPE_CHECKING:
    from ..runtime import Runtime

log = logging.getLogger(__name__)
GRANT = TypeAdapter(ProductGrant)
MAX_INTERNAL_BODY = 1024 * 1024
Operation = Literal["registration", "pair", "redeem", "validate", "models", "catalog", "agent_card", "skills", "skill", "skill_info", "execute"]


class RedeemRequest(Contract):
    state: str = Field(min_length=43, max_length=43, pattern=r"^[A-Za-z0-9_-]+$")
    browser: SecretStr = Field(min_length=43, max_length=43)
    code: SecretStr = Field(min_length=52, max_length=64)
    issuer: str = Field(max_length=2048)


class LoginActivated(Contract):
    user_id: str
    binding: Binding
    expires_at: int
    return_path: str


class ModelCatalog(Contract):
    models: list[str]


class ConnectedService:
    def __init__(self, runtime: Runtime):
        self.runtime = runtime
        if runtime.product is None or runtime.product_identity is None:
            raise ValueError("Connected mode requires canonical product authority.")
        self.settings = runtime.product.settings
        self.authority = SessionAuthority(self.settings.moyai_database_schema, runtime.security)
        self.signer = URLSafeTimedSerializer(
            self.settings.session_secret, salt="moyai-connected-broker-v1",
            signer_kwargs={"digest_method": hashlib.sha256},
        )
        self.repository: GrantRepository | None = None
        self.keys: InstallationKeys | None = None
        self.outbox: asyncio.Task[None] | None = None

    @property
    def local(self) -> bool:
        return self.settings.moyai_runtime_role == "broker"

    @property
    def callback(self) -> str:
        return canonical_base(self.settings.public_url) + "/auth/litellm/callback"

    async def start(self) -> None:
        if not self.local:
            return
        config = self.runtime.product_config
        installation = config.installation if config else None
        if installation is None or installation.gateway_installation_id is None:
            raise ValueError("Connected mode requires its recorded installation identity.")
        path = self.settings.gateway_connection_key_file or self.settings.data_dir / "gateway" / "keys.json"
        # Projected Kubernetes Secrets use a symlink. Resolve the explicit
        # operator mount once, then apply the regular protected-file reader.
        if self.settings.gateway_connection_key_source == "existingSecret":
            path = path.resolve(strict=True)
        self.keys = InstallationKeys.read(path, installation.gateway_installation_id)
        if not self.settings.gateway_connection_client_id:
            return  # Registration remains available before admin pairing.
        protocol = ProtocolClient(
            self.settings.gateway_connection_base_url,
            self.settings.gateway_connection_client_id, self.keys,
            ca_bundle=self.settings.gateway_connection_ca_bundle,
            allow_local_qualification=self.settings.gateway_connection_qualification == "local",
        )
        self.repository = GrantRepository(
            self.runtime.database.sessions, self.runtime.security, protocol, self._check_session,
            authority=self.authority,
        )
        self.outbox = asyncio.create_task(self._drain())

    async def close(self) -> None:
        if self.outbox is not None:
            self.outbox.cancel()
            await asyncio.gather(self.outbox, return_exceptions=True)
            self.outbox = None
        if self.repository is not None:
            await self.repository.protocol.close()
            self.repository = None
        self.keys = None

    async def _check_session(self, db: AsyncSession, binding: Binding) -> None:
        await self.authority.check(db, binding)

    async def _drain(self) -> None:
        while True:
            try:
                if await self.pairing() is not None:
                    await self.require_repository().drain_revocations()
                    async with self.runtime.database.sessions.begin() as db:
                        await self.authority.expire_transactions(db)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - credentials and SQL parameters must not enter logs
                log.warning("Gateway revocation delivery is unavailable; local sessions remain revoked.")
            await asyncio.sleep(5)

    def require_repository(self) -> GrantRepository:
        if self.repository is None:
            raise GatewayUnavailable("Configure the approved Gateway client before pairing.")
        return self.repository

    async def pairing(self) -> Pairing | None:
        """Read public, pinned metadata without loading keys in an API/worker."""
        from .models import GatewayPairing

        config = self.runtime.product_config
        installation = config.installation if config else None
        if installation is None or installation.gateway_installation_id is None:
            return None
        async with self.runtime.database.sessions() as db:
            row = await db.get(GatewayPairing, str(installation.gateway_installation_id))
            if row is None:
                return None
            pairing = Pairing.model_validate_json(row.contract)
            if pairing.connected_apps.qualification and self.settings.gateway_connection_qualification != "local":
                raise GatewayUnavailable("This Gateway is only available for local qualification.")
            if (
                pairing.client_id != self.settings.gateway_connection_client_id
                or pairing.connected_apps.issuer != self.settings.gateway_connection_base_url.rstrip("/")
            ):
                raise GatewayUnavailable("The pinned Gateway configuration changed.")
            return pairing

    async def session_view(self, grant: ProductGrant | None):
        from .contracts import GatewayIdentity, GatewaySessionView
        from .models import GatewayCredential
        view = GatewaySessionView(
            paired=await self.pairing() is not None, signed_in=False,
            base_url=self.settings.gateway_connection_base_url,
        )
        if grant is None or grant.connected is None:
            return view
        async with self.runtime.database.sessions() as db:
            await self.authority.check(db, grant.connected, user_id=grant.user_id)
            raw = await db.scalar(select(GatewayCredential.identity).where(
                GatewayCredential.id == str(grant.connected.session_id),
                GatewayCredential.status == "active",
            ))
        if not raw:
            raise HTTPException(401, "This Gateway login ended. Sign in again.")
        identity = GatewayIdentity.model_validate_json(raw)
        if identity.context_id != grant.connected.context_id:
            raise HTTPException(401, "The Gateway login context changed.")
        return view.model_copy(update={
            "signed_in": True, "context_id": identity.context_id,
            "context_kind": identity.context_kind, "team_id": identity.team_id,
        })

    def envelope(self, operation: Operation, body: bytes, grant: ProductGrant | None) -> str:
        return self.signer.dumps({
            "version": 1, "operation": operation, "body": hashlib.sha256(body).hexdigest(),
            "grant": GRANT.dump_python(grant, mode="json") if grant else None,
        })

    def verify(self, operation: Operation, body: bytes, envelope: str) -> ProductGrant | None:
        if len(body) > MAX_INTERNAL_BODY or len(envelope) > MAX_INTERNAL_BODY:
            raise HTTPException(413, "The Gateway broker request exceeds its limit.")
        try:
            value = self.signer.loads(envelope, max_age=30)
            if (
                not isinstance(value, dict) or value.get("version") != 1
                or value.get("operation") != operation
                or not hmac.compare_digest(value.get("body", ""), hashlib.sha256(body).hexdigest())
            ):
                raise ValueError
            return GRANT.validate_python(value["grant"]) if value["grant"] is not None else None
        except (BadSignature, ValueError, TypeError, KeyError):
            raise HTTPException(403, "The Gateway broker authority is invalid or expired.") from None

    async def call(
        self, operation: Operation, payload: dict[str, Any], *, grant: ProductGrant | None = None,
    ) -> dict[str, Any]:
        content = json.dumps(payload, separators=(",", ":")).encode()
        if len(content) > MAX_INTERNAL_BODY:
            raise HTTPException(413, "The Gateway broker request exceeds its limit.")
        if self.local:
            return await self.perform(operation, payload, grant)
        headers = {
            "Authorization": "Bearer " + self.envelope(operation, content, grant),
            "Content-Type": "application/json", "Accept-Encoding": "identity",
        }
        if self.settings.cloudflare_access_client_id:
            headers.update({
                "CF-Access-Client-Id": self.settings.cloudflare_access_client_id,
                "CF-Access-Client-Secret": self.settings.cloudflare_access_client_secret,
            })
        try:
            async with httpx.AsyncClient(
                timeout=30, trust_env=False, follow_redirects=False,
                transport=httpx.AsyncHTTPTransport(retries=0),
            ) as client, client.stream(
                "POST", self.settings.broker_base_url + "/broker/connected/" + operation,
                content=content, headers=headers,
            ) as response:
                if response.status_code == 401:
                    raise GrantRevoked()
                if response.status_code in {403, 429}:
                    raise GatewayDenied(response.status_code)
                if response.status_code != 200:
                    raise GatewayUnavailable("The Gateway broker could not complete this operation.")
                data = bytearray()
                async for chunk in response.aiter_bytes():
                    data.extend(chunk)
                    if len(data) > 1024 * 1024:
                        raise GatewayUnavailable("The Gateway broker response exceeds its limit.")
            result = json.loads(data)
            if not isinstance(result, dict):
                raise TypeError
            return result
        except (httpx.HTTPError, ValueError, TypeError):
            raise GatewayUnavailable("The Gateway broker is unavailable.") from None

    async def perform(
        self, operation: Operation, payload: dict[str, Any], grant: ProductGrant | None,
    ) -> dict[str, Any]:
        if not self.local:
            raise GatewayUnavailable("This process does not own Gateway credentials.")
        identity = self.runtime.product_identity
        assert identity is not None
        if operation in {"registration", "pair"}:
            principal = await identity.require_current(grant)
            if principal.role != "admin":
                raise HTTPException(403, "An administrator must pair the installation.")
            if payload:
                raise HTTPException(422, "Pairing accepts no caller-selected endpoints or keys.")
            if operation == "registration":
                if self.keys is None:
                    raise GatewayUnavailable("The protected Gateway keystore is unavailable.")
                return self.keys.registration(self.callback).model_dump(mode="json")
            pairing = await self.require_repository().pair()
            return pairing.model_dump(mode="json")
        if operation == "redeem":
            return (await self._redeem(RedeemRequest.model_validate(payload))).model_dump(mode="json")
        if operation == "validate" and not payload:
            principal = await identity.require_current(grant)
            if principal.connected is None:
                raise HTTPException(401, "Sign in through the Gateway to access this context.")
            await self.require_repository().validate(principal.connected)
            return {}
        if operation == "models":
            if payload:
                raise HTTPException(422, "Model discovery accepts no caller-selected context.")
            principal = await identity.require_current(grant)
            if principal.connected is None:
                raise HTTPException(401, "Sign in through the Gateway to select models.")
            return (await self.models(principal.connected)).model_dump(mode="json")
        if operation in {"catalog", "agent_card", "skills", "skill", "skill_info", "execute"}:
            from .resources import GatewayResources, ResourceExecution
            principal = await identity.require_current(grant)
            if principal.connected is None:
                raise HTTPException(401, "Sign in through the Gateway to access its resources.")
            resources = GatewayResources(self)
            if operation == "catalog" and not payload:
                return (await resources.catalog(principal.connected)).model_dump(mode="json")
            if operation == "agent_card" and set(payload) == {"agent_id"}:
                return (await resources.agent_card(principal.connected, payload["agent_id"])).model_dump(mode="json")
            if operation == "skills" and set(payload) <= {"query", "offset"}:
                return (await resources.skills(principal.connected, **payload)).model_dump(mode="json")
            if operation == "skill" and set(payload) == {"name"}:
                return (await resources.skill(principal.connected, payload["name"])).model_dump(mode="json")
            if operation == "skill_info" and set(payload) == {"name"}:
                return (await resources.skill_info(principal.connected, payload["name"])).model_dump(mode="json")
            if operation == "execute":
                call = ResourceExecution.model_validate(payload)
                if call.scope.product_grant != grant:
                    raise HTTPException(403, "The resource call changed its original login.")
                return await resources.execute(call)
            raise HTTPException(422, "The Gateway resource request is invalid.")
        raise HTTPException(404, "Unknown Gateway broker operation.")

    async def _redeem(self, request: RedeemRequest) -> LoginActivated:
        repository = self.require_repository()
        pairing = await repository.pairing()
        async with self.runtime.database.sessions.begin() as db:
            transaction = await self.authority.consume(db, request.state, request.browser.get_secret_value())
        if request.issuer != pairing.connected_apps.issuer:
            raise HTTPException(400, "The login response came from a different Gateway.")
        login_id, identity = await repository.redeem(
            code=request.code, verifier=transaction.verifier, redirect_uri=self.callback,
        )
        try:
            async with self.runtime.database.sessions.begin() as db:
                user_id, binding = await self.authority.activate(
                    db, login_id, identity, transaction,
                    allow_personal=self.settings.gateway_connection_allow_personal,
                )
            return LoginActivated(
                user_id=user_id, binding=binding, expires_at=int(identity.grant_expires_at.timestamp()),
                return_path=transaction.return_path,
            )
        except BaseException:
            # A crash before this cleanup is covered by the pending deadline.
            await repository.revoke(login_id)
            raise

    async def models(self, binding: Binding) -> ModelCatalog:
        """Fresh Gateway authorization, never a global or per-user entitlement cache."""
        repository = self.require_repository()
        token = await repository.access(binding)
        protocol = repository.protocol
        async def authorize() -> None:
            await repository.current(binding)
        try:
            response = await protocol.resource(
                "GET", "/v1/models", token, limit=1024 * 1024, authorize=authorize,
            )
            value = response.json()
            if not isinstance(value, dict) or not isinstance(value.get("data"), list):
                raise TypeError
            models: list[str] = []
            for item in value["data"]:
                alias = item.get("id") if isinstance(item, dict) else None
                if not isinstance(alias, str) or not 1 <= len(alias) <= 200 or any(ord(c) < 32 for c in alias):
                    raise ValueError
                if alias not in models:
                    models.append(alias)
            await repository.current(binding)
            return ModelCatalog(models=models)
        except GatewayDenied as error:
            if error.status == 401:
                await repository.revoke(binding.session_id)
                raise GrantRevoked() from None
            raise
        except (httpx.HTTPError, ValueError, TypeError):
            raise GatewayUnavailable("The Gateway model catalog is unavailable.") from None

    async def logout(self, grant: ProductGrant) -> None:
        if grant.connected is None:
            return
        async with self.runtime.database.sessions.begin() as db:
            await self.authority.logout(db, grant.connected.session_id, user_id=grant.user_id)

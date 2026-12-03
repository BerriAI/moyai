"""Broker-owned encrypted grants and immutable execution/data scope references."""

from sqlalchemy import BigInteger, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from ..models import Base


class GatewayPairing(Base):
    __tablename__ = "moyai_gateway_pairings"
    installation_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    contract: Mapped[str] = mapped_column(Text)
    client_auth_jkt: Mapped[str] = mapped_column(String(43))
    dpop_jkt: Mapped[str] = mapped_column(String(43))
    revision: Mapped[int] = mapped_column(Integer)


class GatewayCredential(Base):
    __tablename__ = "moyai_gateway_credentials"
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    installation_id: Mapped[str] = mapped_column(ForeignKey("moyai_gateway_pairings.installation_id"))
    status: Mapped[str] = mapped_column(String(20), index=True)
    revision: Mapped[int] = mapped_column(Integer)
    # A failed callback can leave an unactivated credential. Its short pending
    # deadline queues revocation without needing an enrolled native user.
    pending_until: Mapped[int] = mapped_column(BigInteger)
    identity: Mapped[str] = mapped_column(Text)
    access_ciphertext: Mapped[str] = mapped_column(Text)
    refresh_ciphertext: Mapped[str] = mapped_column(Text)
    scopes: Mapped[str] = mapped_column(Text)
    access_expires_at: Mapped[int] = mapped_column(BigInteger)
    grant_expires_at: Mapped[int] = mapped_column(BigInteger)
    lease_owner: Mapped[str] = mapped_column(String(36))
    lease_until: Mapped[int] = mapped_column(BigInteger)
    revoke_after: Mapped[int] = mapped_column(BigInteger, index=True)
    revoke_attempts: Mapped[int] = mapped_column(Integer)


class GatewayTurnBinding(Base):
    __tablename__ = "moyai_gateway_turn_bindings"
    turn_id: Mapped[str] = mapped_column(ForeignKey("moyai_turns.id"), primary_key=True)
    login_id: Mapped[str] = mapped_column(ForeignKey("moyai_gateway_credentials.id"))
    grant_id: Mapped[str] = mapped_column(String(36))
    context_id: Mapped[str] = mapped_column(String(64))
    revision: Mapped[int] = mapped_column(Integer)


class GatewayConversationContext(Base):
    __tablename__ = "moyai_gateway_conversation_contexts"
    session_id: Mapped[str] = mapped_column(ForeignKey("moyai_sessions.id"), primary_key=True)
    context_id: Mapped[str] = mapped_column(String(64), index=True)


class GatewaySkillUse(Base):
    __tablename__ = "moyai_gateway_skill_uses"
    session_id: Mapped[str] = mapped_column(ForeignKey("moyai_sessions.id"), primary_key=True)
    name: Mapped[str] = mapped_column(String(64), primary_key=True)


class GatewayUploadContext(Base):
    __tablename__ = "moyai_gateway_upload_contexts"
    upload_id: Mapped[str] = mapped_column(ForeignKey("moyai_uploads.id"), primary_key=True)
    context_id: Mapped[str] = mapped_column(String(64))

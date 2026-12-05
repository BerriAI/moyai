"""The sealed LiteLLM Gateway credential of a person who signed in through the gateway."""

from sqlalchemy import ForeignKey, Integer, Text
from sqlalchemy.orm import Mapped, mapped_column

from .models import Base


class GatewayCredential(Base):
    __tablename__ = "moyai_gateway_credentials"
    user_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"), primary_key=True)
    encrypted: Mapped[str] = mapped_column(Text)
    revision: Mapped[int] = mapped_column(Integer, default=1)

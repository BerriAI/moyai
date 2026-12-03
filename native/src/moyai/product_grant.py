"""Serializable product authority, independent of identity lookup and storage."""

from dataclasses import dataclass

from .connected_apps.contracts import Binding


# Keep concrete annotations: Temporal's payload converter also constructs this
# type in a workflow sandbox, where identity lookup modules need not be loaded.
@dataclass(frozen=True)
class ProductGrant:
    user_id: str
    authority_version: str
    connected: Binding | None = None

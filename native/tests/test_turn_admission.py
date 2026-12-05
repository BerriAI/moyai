"""Admission through its public interface with real PostgreSQL concurrency."""


from test_dispatch_capacity import postgres_database
from test_product_role_authority import role

__all__ = ["postgres_database", "role"]

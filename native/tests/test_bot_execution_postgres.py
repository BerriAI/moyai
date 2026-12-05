"""PostgreSQL serializes bot input and child admission without lock inversion."""


from test_dispatch_capacity import postgres_database

__all__ = ["postgres_database"]

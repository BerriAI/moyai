"""Explicit v1 product surface restrictions for Gateway delegation."""


def unavailable_path(path: str) -> bool:
    prefixes = (
        "/hooks/", "/api/bots", "/api/dot", "/api/responsibilities",
        "/api/automations", "/api/product/automations", "/api/settings/automations",
        "/api/settings/skills", "/api/settings/memory", "/api/product/memory",
        "/api/skill-learning", "/api/slack", "/api/swarms",
    )
    return any(path == prefix.rstrip("/") or path.startswith(prefix.rstrip("/") + "/") for prefix in prefixes) or (
        path.startswith("/api/sessions/") and "/sharing" in path
    )

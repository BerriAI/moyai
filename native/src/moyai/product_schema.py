"""Reviewed native application migration; never invoked implicitly by startup.

Explicit release command integration:
    await migrate_product_schema(engine, schema=config.native_schema,
                                 source_schema=config.product_schema)
Normal API/worker startup:
    await verify_product_schema(engine, schema=settings.database_schema)

v1 creates missing native application tables, explicitly widens canonical user
IDs/FKs/scope columns to VARCHAR(512), and installs immutable turn-authority
bindings. create_all is used ONLY for missing tables in this explicit migration;
ALTER TABLE performs upgrades of existing columns. A version+manifest receipt
prevents an unchanged version name from silently applying a later model change.
v2 adds automation authority/occurrence/operation bindings. The v1 inventory and
receipt remain unchanged; neither migration enables or copies any automation.

This covers Moyai's application tables, not the SDK's independent lazy DDL.
Legacy source schemas are never modified.
The caller must use the existing product maintenance/drain boundary for a
production cutover. These transaction locks do not stop in-flight external work.
"""

from __future__ import annotations

import hashlib
import json
import re
from importlib import import_module

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Integer,
    MetaData,
    String,
    Text,
    UniqueConstraint,
    inspect,
    text,
)
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine
from sqlalchemy.schema import CreateColumn

from .models import Base, now

AUTHORITY_SCHEMA_VERSION = "2026-10-15-product-authority-v1"
AUTOMATION_SCHEMA_VERSION = "2026-10-15-product-automations-v2"
INFERENCE_SCHEMA_VERSION = "2026-10-15-product-inference-v3"
AUTOMATION_CONTEXT_SCHEMA_VERSION = "2026-10-15-product-automation-context-v4"
CONTINUATION_SCHEMA_VERSION = "2026-10-15-product-continuation-v5"
SLACK_SCHEMA_VERSION = "2026-10-15-product-slack-v6"
MEMORY_SCHEMA_VERSION = "2026-10-15-product-memory-v7"
AUTOMATION_ACCESS_SCHEMA_VERSION = "2026-10-15-product-automation-access-v8"
CONTINUATION_CAPTURE_SCHEMA_VERSION = "2026-10-15-product-continuation-capture-v9"
CREDENTIAL_REQUEST_SCHEMA_VERSION = "2026-10-15-product-credential-requests-v10"
MEMORY_REVIEW_SCHEMA_VERSION = "2026-10-15-product-memory-review-v11"
DRAIN_SCHEMA_VERSION = "2026-10-15-product-drain-v12"
GIT_OPERATION_SCHEMA_VERSION = "2026-10-15-product-git-operations-v13"
EXECUTION_COMPATIBILITY_SCHEMA_VERSION = "2026-10-16-product-execution-v14"
BILLING_STORAGE_SCHEMA_VERSION = "2026-10-16-product-billing-storage-v15"
SWARM_SCHEMA_VERSION = "2026-10-16-native-swarms-v16"
GITHUB_WORKFLOW_SCHEMA_VERSION = "2026-10-16-product-github-workflows-v17"
DELEGATION_SCHEMA_VERSION = "2026-10-16-interactive-delegation-v18"
SLACK_ACTIVITY_SCHEMA_VERSION = "2026-10-17-slack-activity-v19"
SLACK_TURN_SOURCE_SCHEMA_VERSION = "2026-10-17-slack-turn-source-v20"
MESSAGE_SOURCE_SCHEMA_VERSION = "2026-10-18-message-sources-v21"
GOAL_SCHEMA_VERSION = "2026-10-17-goals-v22"
AUTOMATION_CHAT_SCHEMA_VERSION = "2026-10-19-automation-chats-v23"
PRIVATE_AUTOMATION_SCHEMA_VERSION = "2026-11-21-private-automations-v24"
SLACK_WEB_SCHEMA_VERSION = "2026-11-21-slack-web-v25"
SKILL_LEARNING_SCHEMA_VERSION = "2026-11-21-skill-learning-v26"
PERSONAL_OAUTH_SCHEMA_VERSION = "2026-11-23-personal-oauth-v27"
RESPONSIBILITY_SCHEMA_VERSION = "2026-11-23-responsibilities-v28"
RESPONSIBILITY_WORKFLOW_SCHEMA_VERSION = "2026-11-24-responsibility-workflows-v29"
PERSONAL_DOT_SCHEMA_VERSION = "2026-11-24-personal-dot-v30"
DOT_DISCOVERY_SCHEMA_VERSION = "2026-11-24-dot-discovery-v31"
DOT_SLACK_SCHEMA_VERSION = "2026-11-24-dot-slack-v32"
SLACK_APPS_SCHEMA_VERSION = "2026-11-25-slack-apps-v33"
OAUTH_AUTHORIZATION_SCHEMA_VERSION = "2026-11-25-oauth-authorization-v34"
DOT_CANONICAL_ITEM_SCHEMA_VERSION = "2026-11-26-dot-canonical-items-v35"
DOT_SYNC_PROBE_SCHEMA_VERSION = "2026-11-28-dot-sync-probe-v36"
BOT_SCHEMA_VERSION = "2026-11-28-bots-v37"
BOT_RESOURCE_SCHEMA_VERSION = "2026-11-28-bot-resources-v38"
BOT_EXECUTION_SCHEMA_VERSION = "2026-11-28-bot-execution-v39"
BOT_SLACK_SCHEMA_VERSION = "2026-11-28-bot-slack-v40"
BOT_SLACK_EXECUTION_SCHEMA_VERSION = "2026-11-28-bot-slack-execution-v41"
BOT_SLACK_RUNTIME_SCHEMA_VERSION = "2026-11-30-bot-slack-runtime-v42"
BOT_MODELS_SCHEMA_VERSION = "2026-11-30-bot-models-v43"
BOT_USAGE_SCHEMA_VERSION = "2026-11-30-bot-usage-v44"
BOT_INBOX_SCHEMA_VERSION = "2026-11-30-bot-inbox-v45"
DOT_CALENDAR_WATCH_SCHEMA_VERSION = "2026-11-30-dot-calendar-watch-v46"
DOT_GMAIL_WATCH_SCHEMA_VERSION = "2026-11-30-dot-gmail-watch-v47"
BOT_ACCESS_REQUEST_SCHEMA_VERSION = "2026-11-30-bot-access-requests-v48"
BOT_PEER_SCHEMA_VERSION = "2026-11-30-bot-peers-v49"
BOT_PEER_REQUEST_SCHEMA_VERSION = "2026-11-30-bot-peer-requests-v50"
BOT_TEMPLATE_SCHEMA_VERSION = "2026-11-30-bot-templates-v51"
BOT_SHARED_MEMORY_SCHEMA_VERSION = "2026-12-01-bot-shared-memory-v52"
BOT_SHARED_COORDINATOR_SCHEMA_VERSION = "2026-12-01-bot-shared-coordinator-v53"
BOT_SLACK_POLICY_SCHEMA_VERSION = "2026-12-01-bot-slack-policy-v54"
BOT_AUTOMATION_POLICY_SCHEMA_VERSION = "2026-12-01-bot-automation-policy-v55"
BOT_TASK_SCHEMA_VERSION = "2026-12-01-bot-tasks-v56"
BOT_PROMISE_SCHEMA_VERSION = "2026-12-01-bot-promises-v57"
BOT_TASK_ASSIGNEE_SCHEMA_VERSION = "2026-12-01-bot-task-assignees-v58"
CHAT_SHARING_SCHEMA_VERSION = "2026-12-01-chat-sharing-v59"
RECOVERY_RESULTS_SCHEMA_VERSION = "2026-12-03-recovery-results-v60"
GUEST_EXECUTION_SCHEMA_VERSION = "2026-12-03-guest-execution-v61"
GATEWAY_LOGIN_SCHEMA_VERSION = "2026-12-04-gateway-login-v62"
GUEST_NAMESPACE_SCHEMA_VERSION = "2026-12-04-guest-namespace-v63"
BILLING_POLICY_SCHEMA_VERSION = "2026-12-07-workspace-billing-v64"
WORKSPACE_FEATURES_SCHEMA_VERSION = "2026-12-07-workspace-features-v65"
SHARED_TOOL_OWNERSHIP_VERSION = "2026-12-07-shared-tool-ownership-v66"
SESSION_HARNESS_SCHEMA_VERSION = "2026-12-08-session-harness-v67"
BOT_TEAMS_SCHEMA_VERSION = "2026-12-08-bot-teams-v68"
RETIRED_SETTINGS_SCHEMA_VERSION = "2026-12-08-retired-settings-v69"
PRODUCT_SCHEMA_VERSION = RETIRED_SETTINGS_SCHEMA_VERSION
RECEIPTS = "moyai_app_schema_versions"
GRANT_TABLE = "moyai_product_turn_authority"
GRANT_TRIGGER = "moyai_product_grant_immutable"
AUTOMATION_CONTEXT_TABLE = "moyai_product_automation_execution_contexts"
AUTOMATION_CONTEXT_TRIGGER = "moyai_product_automation_context_immutable"
CONTINUATION_CAPTURE_TABLE = "moyai_product_continuation_captures"
CONTINUATION_CAPTURE_TRIGGER = "moyai_product_continuation_capture_immutable"
GRANT_FUNCTION_BODY = (
    "BEGIN IF NEW IS DISTINCT FROM OLD THEN "
    "RAISE EXCEPTION 'Admitted product authority is immutable' USING ERRCODE='23514'; "
    "END IF; RETURN NEW; END"
)
CAPTURE_FUNCTION_BODY = (
    "BEGIN RAISE EXCEPTION 'Captured product workspace evidence is immutable' USING ERRCODE='55000'; END"
)
IDENTITY_COLUMNS = {"actor_id", "owner_id", "author_id", "user_id", "last_actor_id", "scope_key"}
AUTHORITY_TABLES = frozenset({
    "moyai_inference_usage", "moyai_login_attempts", "moyai_pr_publications",
    "moyai_slack_inbox", "moyai_users", "moyai_connections", "moyai_session_folders",
    "moyai_sessions", "moyai_setting_secrets", "moyai_setting_skills",
    "moyai_computer_desktops", "moyai_computer_leases", "moyai_computer_operations",
    "moyai_session_links", "moyai_session_preferences", "moyai_session_reads",
    "moyai_setting_automations", "moyai_slack_threads", "moyai_subagent_labels",
    "moyai_turns", "moyai_uploads", "moyai_artifacts", "moyai_deliveries",
    "moyai_effects", "moyai_events", "moyai_messages", "moyai_product_turn_authority",
    "moyai_setting_automation_runs", "moyai_turn_images",
})
AUTOMATION_TABLES = frozenset({
    "moyai_product_automation_bindings", "moyai_product_automation_occurrences",
    "moyai_product_automation_operations",
})
INFERENCE_TABLES = frozenset({"moyai_product_inference_requests"})
AUTOMATION_CONTEXT_TABLES = frozenset({
    AUTOMATION_CONTEXT_TABLE, "moyai_product_automation_event_cursors",
})
CONTINUATION_TABLES = frozenset({
    "moyai_product_continuations", "moyai_product_workspace_restorations", "moyai_product_execution_contexts",
})
SLACK_TABLES = frozenset({"moyai_product_slack_bindings"})
SLACK_TURN_SOURCE_TABLES = frozenset({"moyai_slack_turn_sources"})
MEMORY_TABLES = frozenset({"moyai_product_memory_operations", "moyai_product_memory_barriers"})
AUTOMATION_ACCESS_TABLES = frozenset({"moyai_product_automation_chat_grants"})
CONTINUATION_CAPTURE_TABLES = frozenset({CONTINUATION_CAPTURE_TABLE})
CREDENTIAL_REQUEST_TABLES = frozenset({"moyai_product_credential_requests"})
MEMORY_REVIEW_TABLES = frozenset({"moyai_product_memory_reviews"})
DRAIN_STATE_TABLE = "moyai_product_drain_state"
DRAIN_TABLES = frozenset({DRAIN_STATE_TABLE, "moyai_product_drain_workers", "moyai_product_drain_receipts"})
GIT_OPERATION_TABLES = frozenset({"moyai_product_git_operations"})
SWARM_TABLES = frozenset({
    "moyai_swarm_missions", "moyai_swarm_members", "moyai_swarm_posts",
    "moyai_swarm_turns", "moyai_swarm_operations",
})
MIGRATIONS = (
    (AUTHORITY_SCHEMA_VERSION, AUTHORITY_TABLES),
    (AUTOMATION_SCHEMA_VERSION, AUTOMATION_TABLES),
    (INFERENCE_SCHEMA_VERSION, INFERENCE_TABLES),
    (AUTOMATION_CONTEXT_SCHEMA_VERSION, AUTOMATION_CONTEXT_TABLES),
    (CONTINUATION_SCHEMA_VERSION, CONTINUATION_TABLES),
    (SLACK_SCHEMA_VERSION, SLACK_TABLES),
    (MEMORY_SCHEMA_VERSION, MEMORY_TABLES),
    (AUTOMATION_ACCESS_SCHEMA_VERSION, AUTOMATION_ACCESS_TABLES),
    (CONTINUATION_CAPTURE_SCHEMA_VERSION, CONTINUATION_CAPTURE_TABLES),
    (CREDENTIAL_REQUEST_SCHEMA_VERSION, CREDENTIAL_REQUEST_TABLES),
    (MEMORY_REVIEW_SCHEMA_VERSION, MEMORY_REVIEW_TABLES),
    (DRAIN_SCHEMA_VERSION, DRAIN_TABLES),
    (GIT_OPERATION_SCHEMA_VERSION, GIT_OPERATION_TABLES),
    # A durable release barrier: v13 candidates cannot resume the new workflow commands.
    (EXECUTION_COMPATIBILITY_SCHEMA_VERSION, frozenset()),
    # Passive tables only. Explicit billing_storage commands install mirrors,
    # backfill records and select the read source after exact validation.
    (BILLING_STORAGE_SCHEMA_VERSION, frozenset({"moyai_billing_records", "moyai_billing_storage"})),
    (SWARM_SCHEMA_VERSION, SWARM_TABLES),
    # New tool schemas/operation kinds cannot be resumed by the previous worker.
    (GITHUB_WORKFLOW_SCHEMA_VERSION, frozenset()),
    (DELEGATION_SCHEMA_VERSION, frozenset({"moyai_delegated_sessions", "moyai_delegated_turns"})),
    (SLACK_ACTIVITY_SCHEMA_VERSION, frozenset({"moyai_slack_activity"})),
    (SLACK_TURN_SOURCE_SCHEMA_VERSION, SLACK_TURN_SOURCE_TABLES),
    (MESSAGE_SOURCE_SCHEMA_VERSION, frozenset({"moyai_message_sources", "moyai_delivery_schedule"})),
    (GOAL_SCHEMA_VERSION, frozenset({"moyai_goals", "moyai_goal_turns", "moyai_goal_receipts"})),
    (AUTOMATION_CHAT_SCHEMA_VERSION, frozenset({"moyai_product_automation_turns"})),
    (PRIVATE_AUTOMATION_SCHEMA_VERSION, frozenset()),
    (SLACK_WEB_SCHEMA_VERSION, frozenset({"moyai_slack_web_links", "moyai_slack_web_turns"})),
    (SKILL_LEARNING_SCHEMA_VERSION, frozenset({
        "moyai_skill_learning_preferences", "moyai_skill_learning_jobs", "moyai_learned_skills",
    })),
    (PERSONAL_OAUTH_SCHEMA_VERSION, frozenset({"moyai_oauth_credentials", "moyai_oauth_authorizations"})),
    (RESPONSIBILITY_SCHEMA_VERSION, frozenset({
        "moyai_responsibilities", "moyai_responsibility_assignments", "moyai_responsibility_findings",
        "moyai_responsibility_completions",
    })),
    (RESPONSIBILITY_WORKFLOW_SCHEMA_VERSION, frozenset({"moyai_responsibility_wakes"})),
    (PERSONAL_DOT_SCHEMA_VERSION, frozenset({
        "moyai_personal_dots", "moyai_dot_attention_turns", "moyai_dot_notifications",
    })),
    (DOT_DISCOVERY_SCHEMA_VERSION, frozenset({"moyai_dot_discovery_turns", "moyai_dot_items"})),
    (DOT_SLACK_SCHEMA_VERSION, frozenset({"moyai_dot_slack_preferences", "moyai_dot_slack_conversations"})),
    (SLACK_APPS_SCHEMA_VERSION, frozenset()),
    (OAUTH_AUTHORIZATION_SCHEMA_VERSION, frozenset()),
    (DOT_CANONICAL_ITEM_SCHEMA_VERSION, frozenset({"moyai_dot_canonical_items"})),
    (DOT_SYNC_PROBE_SCHEMA_VERSION, frozenset()),
    (BOT_SCHEMA_VERSION, frozenset({"moyai_bots", "moyai_bot_memberships", "moyai_bot_changes"})),
    (BOT_RESOURCE_SCHEMA_VERSION, frozenset({"moyai_bot_connection_grants"})),
    (BOT_EXECUTION_SCHEMA_VERSION, frozenset({
        "moyai_bot_runtime", "moyai_bot_sessions", "moyai_bot_inputs", "moyai_bot_turn_authority",
    })),
    (BOT_SLACK_SCHEMA_VERSION, frozenset({"moyai_bot_slack_apps", "moyai_bot_slack_authorizations"})),
    (BOT_SLACK_EXECUTION_SCHEMA_VERSION, frozenset({"moyai_bot_slack_threads"})),
    (BOT_SLACK_RUNTIME_SCHEMA_VERSION, frozenset({
        "moyai_bot_slack_inbox_schedule", "moyai_bot_slack_turn_sources",
    })),
    (BOT_MODELS_SCHEMA_VERSION, frozenset({"moyai_bot_model_defaults"})),
    (BOT_USAGE_SCHEMA_VERSION, frozenset({"moyai_bot_model_budgets"})),
    (BOT_INBOX_SCHEMA_VERSION, frozenset({"moyai_bot_inbox_notices", "moyai_bot_inbox_preferences"})),
    (DOT_CALENDAR_WATCH_SCHEMA_VERSION, frozenset({"moyai_dot_calendar_watches"})),
    (DOT_GMAIL_WATCH_SCHEMA_VERSION, frozenset({"moyai_dot_gmail_watches"})),
    (BOT_ACCESS_REQUEST_SCHEMA_VERSION, frozenset({"moyai_bot_access_requests"})),
    (BOT_PEER_SCHEMA_VERSION, frozenset({"moyai_bot_peer_grants"})),
    (BOT_PEER_REQUEST_SCHEMA_VERSION, frozenset({"moyai_bot_peer_requests"})),
    (BOT_TEMPLATE_SCHEMA_VERSION, frozenset({"moyai_bot_templates", "moyai_bot_template_changes"})),
    (BOT_SHARED_MEMORY_SCHEMA_VERSION, frozenset({"moyai_bot_shared_memory"})),
    (BOT_SHARED_COORDINATOR_SCHEMA_VERSION, frozenset({
        "moyai_bot_shared_coordinators", "moyai_bot_slack_subscriptions", "moyai_bot_slack_turn_routes",
    })),
    (BOT_SLACK_POLICY_SCHEMA_VERSION, frozenset({"moyai_bot_slack_policies"})),
    (BOT_AUTOMATION_POLICY_SCHEMA_VERSION, frozenset({"moyai_bot_automation_policies"})),
    (BOT_TASK_SCHEMA_VERSION, frozenset({
        "moyai_bot_task_boards", "moyai_bot_tasks", "moyai_bot_task_dependencies", "moyai_bot_task_changes",
    })),
    (BOT_PROMISE_SCHEMA_VERSION, frozenset({
        "moyai_bot_promises", "moyai_bot_promise_changes", "moyai_bot_promise_wakes",
    })),
    (BOT_TASK_ASSIGNEE_SCHEMA_VERSION, frozenset({"moyai_bot_task_assignees"})),
    (CHAT_SHARING_SCHEMA_VERSION, frozenset({"moyai_chat_memberships", "moyai_chat_turn_memberships"})),
    (RECOVERY_RESULTS_SCHEMA_VERSION, frozenset()),
    (GUEST_EXECUTION_SCHEMA_VERSION, frozenset({
        "moyai_guest_executions", "moyai_guest_runs", "moyai_guest_operations",
    })),
    (GATEWAY_LOGIN_SCHEMA_VERSION, frozenset({"moyai_gateway_credentials"})),
    (GUEST_NAMESPACE_SCHEMA_VERSION, frozenset({"moyai_guest_namespaces"})),
    (BILLING_POLICY_SCHEMA_VERSION, frozenset({"moyai_workspace_billing_policy"})),
    (WORKSPACE_FEATURES_SCHEMA_VERSION, frozenset({"moyai_workspace_features"})),
    (SHARED_TOOL_OWNERSHIP_VERSION, frozenset()),
    (SESSION_HARNESS_SCHEMA_VERSION, frozenset()),
    (BOT_TEAMS_SCHEMA_VERSION, frozenset({"moyai_bot_teams_apps", "moyai_bot_teams_messages"})),
    (RETIRED_SETTINGS_SCHEMA_VERSION, frozenset()),
)

# Tables a version removes, children first. Earlier versions still list them, so
# no historical manifest changes. Only this explicit migration drops them. The
# online engine records the version and leaves them, because the release still
# running requires them at startup.
RETIRED_TABLES: dict[str, tuple[str, ...]] = {
    RETIRED_SETTINGS_SCHEMA_VERSION: (
        "moyai_setting_automation_runs", "moyai_setting_automations",
        "moyai_setting_secrets", "moyai_setting_skills",
    ),
}

# Existing tables can gain reviewed plain nullable columns without changing
# their historical manifests. Register each (table, column) at its first
# migration version, alongside a frozen online expansion. No entries are
# needed for columns introduced with their table.
COLUMN_MIGRATIONS: dict[str, frozenset[tuple[str, str]]] = {
    SESSION_HARNESS_SCHEMA_VERSION: frozenset({("moyai_sessions", "harness")}),
    SHARED_TOOL_OWNERSHIP_VERSION: frozenset({("moyai_turns", "tool_ownership"), ("moyai_workspace_billing_policy", "includes_tool_access")}),
    BILLING_POLICY_SCHEMA_VERSION: frozenset({("moyai_turns", "billing_payer_id"), ("moyai_turns", "billing_payer_version")}),
    RECOVERY_RESULTS_SCHEMA_VERSION: frozenset({
        ("moyai_effects", "dispatch_token"), ("moyai_effects", "result_object"),
        ("moyai_product_inference_requests", "request_fingerprint"),
        ("moyai_product_inference_requests", "result_object"),
    }),
    DOT_SYNC_PROBE_SCHEMA_VERSION: frozenset({("moyai_dot_discovery_turns", "sync_probe")}),
    BOT_SLACK_EXECUTION_SCHEMA_VERSION: frozenset({("moyai_bot_connection_grants", "slack_allowed")}),
    OAUTH_AUTHORIZATION_SCHEMA_VERSION: frozenset({("moyai_oauth_credentials", "authorization_revision")}),
    PRIVATE_AUTOMATION_SCHEMA_VERSION: frozenset({("moyai_product_automation_turns", "visibility")}),
    SLACK_APPS_SCHEMA_VERSION: frozenset({
        ("moyai_deliveries", "slack_app"),
        ("moyai_dot_slack_preferences", "slack_app"),
        ("moyai_product_slack_bindings", "slack_app"),
        ("moyai_slack_threads", "slack_app"),
        ("moyai_slack_web_links", "slack_app"),
    }),
}


class ProductSchemaError(RuntimeError):
    pass





def _schema(value: str | None) -> str:
    if not value or not re.fullmatch(r"[a-z][a-z0-9_]{0,62}", value):
        raise ProductSchemaError("Select an explicit native execution schema.")
    if value in {"pg_catalog", "information_schema"}:
        raise ProductSchemaError("System schemas cannot contain the native application.")
    return value


def _is_identity(table: str, column: str) -> bool:
    if table == "moyai_billing_records":
        return False  # Shared historical identifiers retain their original unrestricted text.
    return (table == "moyai_users" and column == "id") or column in IDENTITY_COLUMNS


def _historical_columns(metadata: MetaData, *, version: str) -> None:
    versions = [item[0] for item in MIGRATIONS]
    introduced: set[tuple[str, str]] = set()
    for birth, columns in COLUMN_MIGRATIONS.items():
        if birth not in versions or introduced.intersection(columns):
            raise ProductSchemaError("Native columns require one reviewed migration version.")
        introduced.update(columns)
        for table_name, column_name in columns:
            earlier_tables = frozenset().union(*(tables for _, tables in MIGRATIONS[:versions.index(birth)]))
            if table_name not in earlier_tables:
                raise ProductSchemaError("Column migrations must extend an earlier table.")
            table = next((table for table in metadata.tables.values() if table.name == table_name), None)
            if table is None:
                continue  # The table itself did not exist at this version.
            column = table.columns.get(column_name)
            if column is None or (
                not column.nullable or column.primary_key or column.foreign_keys or column.unique or column.index
                or column.server_default is not None or column.server_onupdate is not None
                or column.computed is not None or column.identity is not None or column.constraints
                or type(column.type) not in {String, Text, Integer, Boolean}
                or any(column_name in index.columns or any(
                    re.search(r"\b" + re.escape(column_name) + r"\b", str(expression))
                    for expression in index.expressions
                ) for index in table.indexes)
                or any(column_name in getattr(constraint, "columns", ()) or (
                    isinstance(constraint, CheckConstraint)
                    and re.search(r"\b" + re.escape(column_name) + r"\b", str(constraint.sqltext))
                ) for constraint in table.constraints)
            ):
                raise ProductSchemaError("Historical column filtering only supports plain nullable additions.")
            if versions.index(birth) <= versions.index(version):
                continue
            # This is an independent inventory copy, never the ORM's table.
            # SQLAlchemy exposes the mutable collection internally on Table.
            table._columns.remove(column)


def application_metadata(schema: str, *, version: str = PRODUCT_SCHEMA_VERSION) -> MetaData:
    """A schema-qualified, versioned application inventory; no runtime startup."""
    schema = _schema(schema)
    versions = [item[0] for item in MIGRATIONS]
    if version not in versions:
        raise ProductSchemaError("Unknown native application migration version.")
    for module in (
        "preferences.settings_models", "inference_usage", "pr_publications", "automations.product_automation_models", "product_inference",
        "automations.product_automation_context_models",
        "continuations.product_continuation_models",
        "product_slack_models",
        "product_memory_models",
        "automations.product_automation_access_models",
        "product_credential_models",
        "product_memory_review_models",
        "product_skill_learning_models",
        "oauth_models",
        "product_drain_models",
        "product_github_models",
        "billing.billing_storage_models",
        "swarm_models",
        "delegation_models",
        "goal_models",
        "responsibility_models",
        "dot_models",
        "bot_models",
        "bot_task_models",
        "bot_promise_models",
        "bot_usage",
        "bot_resource_models",
        "bot_peer_models",
        "bot_template_models",
        "bot_execution_models",
        "bot_slack_models",
        "bot_teams",
        "guest_models",
        "gateway_login_models",
    ):
        import_module(f"{__package__}.{module}")
    current = versions[:versions.index(version) + 1]
    included = frozenset().union(*(item[1] for item in MIGRATIONS[:len(current)])).difference(
        *(tables for retired, tables in RETIRED_TABLES.items() if retired in current)
    )
    reviewed = frozenset().union(*(item[1] for item in MIGRATIONS))
    metadata = MetaData()
    for table in Base.metadata.sorted_tables:
        if not table.name.startswith("moyai_"):
            raise ProductSchemaError("Unexpected table in the native application inventory.")
        if table.name not in reviewed:
            raise ProductSchemaError(f"Native table has no reviewed migration version: {table.name}.")
        if table.name not in included:
            continue
        copy = table.to_metadata(metadata, schema=schema)
        for column in copy.columns:
            if _is_identity(table.name, column.name):
                column.type = String(512)
    _historical_columns(metadata, version=version)
    return metadata


def _manifest(metadata: MetaData) -> str:
    dialect = postgresql.dialect()
    document = [{
        "table": table.name,
        "columns": [{
            "name": column.name, "type": str(column.type.compile(dialect=dialect)),
            "nullable": column.nullable, "primary_key": column.primary_key,
            "foreign_keys": sorted(key.target_fullname for key in column.foreign_keys),
        } for column in table.columns],
        "unique": sorted(
            sorted(column.name for column in constraint.columns)
            for constraint in table.constraints if isinstance(constraint, UniqueConstraint)
        ),
        # New v12 policy; do not change the earlier receipt documents.
        **({"checks": [["moyai_product_drain_singleton", "id = 1"]]} if table.name == DRAIN_STATE_TABLE else {}),
    } for table in metadata.sorted_tables]
    return hashlib.sha256(json.dumps(document, sort_keys=True).encode()).hexdigest()


async def _has_table(connection: AsyncConnection, schema: str, table: str) -> bool:
    return await connection.run_sync(lambda conn: inspect(conn).has_table(table, schema=schema))


async def _verify(
    connection: AsyncConnection, schema: str, metadata: MetaData, *, version: str, structure: bool = True,
) -> None:
    if not await _has_table(connection, schema, RECEIPTS):
        raise ProductSchemaError("Native application migration receipt is missing; run explicit provision first.")
    receipt = (await connection.execute(text(
        f'SELECT manifest FROM "{schema}"."{RECEIPTS}" WHERE version=:version'
    ), {"version": version})).scalar_one_or_none()
    if receipt != _manifest(metadata):
        raise ProductSchemaError("Native application migration version/manifest differs; review a versioned migration.")
    if not structure:
        return
    dialect = postgresql.dialect()
    for table in metadata.sorted_tables:
        if not await _has_table(connection, schema, table.name):
            raise ProductSchemaError(f"Required native table is missing: {table.name}.")
        if table.name == "moyai_inference_usage":
            kind = await connection.scalar(text(
                "SELECT relkind::text FROM pg_class WHERE oid=to_regclass(:name)"
            ), {"name": f'"{schema}"."{table.name}"'})
            if kind == "v":
                from .billing.billing_storage import Storage, _state
                from .billing.billing_storage_cutover import verify_consolidated
                source = await connection.scalar(text(
                    f'SELECT source_schema FROM "{schema}".moyai_billing_storage WHERE id=1'
                ))
                if not isinstance(source, str):
                    raise ProductSchemaError("Consolidated billing source receipt is missing.")
                storage = Storage(source, schema)
                await verify_consolidated(connection, storage, await _state(connection, storage))
                continue
        columns = await connection.run_sync(
            lambda conn, name=table.name: inspect(conn).get_columns(name, schema=schema)
        )
        actual = {column["name"]: column for column in columns}
        for column in table.columns:
            saved = actual.get(column.name)
            if saved is None or bool(saved["nullable"]) != column.nullable:
                raise ProductSchemaError(f"Native column is incompatible: {table.name}.{column.name}.")
            if _is_identity(table.name, column.name):
                kind = saved["type"]
                length = kind.length if isinstance(kind, String) else None
                if not isinstance(kind, (String, Text)) or (
                    length is not None and length < 512
                ):
                    raise ProductSchemaError(f"Canonical identity column is too narrow: {table.name}.{column.name}.")
            elif str(saved["type"].compile(dialect=dialect)) != str(column.type.compile(dialect=dialect)):
                raise ProductSchemaError(f"Native column type differs: {table.name}.{column.name}.")
        primary = await connection.run_sync(
            lambda conn, name=table.name: inspect(conn).get_pk_constraint(name, schema=schema)
        )
        if set(primary["constrained_columns"]) != {column.name for column in table.primary_key.columns}:
            raise ProductSchemaError(f"Native primary key differs: {table.name}.")
        unique = await connection.run_sync(
            lambda conn, name=table.name: inspect(conn).get_unique_constraints(name, schema=schema)
        )
        unique_columns = {tuple(sorted(item["column_names"])) for item in unique}
        for constraint in table.constraints:
            if (
                isinstance(constraint, UniqueConstraint)
                and tuple(sorted(column.name for column in constraint.columns)) not in unique_columns
            ):
                raise ProductSchemaError(f"Native uniqueness constraint differs: {table.name}.")
        if table.name == DRAIN_STATE_TABLE:
            checks = await connection.run_sync(
                lambda conn: inspect(conn).get_check_constraints(DRAIN_STATE_TABLE, schema=schema)
            )
            singleton = next((item for item in checks if item["name"] == "moyai_product_drain_singleton"), None)
            if singleton is None or re.sub(r"[\s()]", "", singleton["sqltext"]) != "id=1":
                raise ProductSchemaError("The native maintenance singleton constraint differs.")
        indexes = await connection.run_sync(
            lambda conn, name=table.name: inspect(conn).get_indexes(name, schema=schema)
        )
        by_name = {index["name"]: index for index in indexes}
        for index in table.indexes:
            # SQLAlchemy shortens generated names to PostgreSQL's identifier
            # limit. Verify the identifier it actually emits in CREATE INDEX.
            name = dialect.identifier_preparer.format_index(index).strip('"')
            saved_index = by_name.get(name)
            if (
                saved_index is None or bool(saved_index["unique"]) != index.unique
                or saved_index["column_names"] != [column.name for column in index.columns]
            ):
                raise ProductSchemaError(f"Required native index differs: {table.name}.{name}.")
        foreign = await connection.run_sync(
            lambda conn, name=table.name: inspect(conn).get_foreign_keys(name, schema=schema)
        )
        actual_keys = {
            (tuple(key["constrained_columns"]), key["referred_schema"] or schema,
             key["referred_table"], tuple(key["referred_columns"]))
            for key in foreign
        }
        for constraint in table.foreign_key_constraints:
            target = constraint.referred_table
            expected = (
                tuple(column.name for column in constraint.columns), target.schema or schema,
                target.name, tuple(element.column.name for element in constraint.elements),
            )
            if expected not in actual_keys:
                raise ProductSchemaError(f"Native foreign key differs: {table.name}.")
    required = [(GRANT_TABLE, GRANT_TRIGGER, 19, GRANT_TRIGGER, GRANT_FUNCTION_BODY)]
    if f"{schema}.{AUTOMATION_CONTEXT_TABLE}" in metadata.tables:
        required.append((AUTOMATION_CONTEXT_TABLE, AUTOMATION_CONTEXT_TRIGGER, 19, GRANT_TRIGGER, GRANT_FUNCTION_BODY))
    if f"{schema}.{CONTINUATION_CAPTURE_TABLE}" in metadata.tables:
        required.append((
            CONTINUATION_CAPTURE_TABLE, CONTINUATION_CAPTURE_TRIGGER, 27,
            CONTINUATION_CAPTURE_TRIGGER, CAPTURE_FUNCTION_BODY,
        ))
    for table_name, trigger_name, events, function_name, body in required:
        trigger = (await connection.execute(text(
            "SELECT t.tgtype,t.tgenabled::text AS tgenabled,p.proname,p.prosrc,pn.nspname AS function_schema "
            "FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid "
            "JOIN pg_namespace n ON n.oid=c.relnamespace "
            "JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace pn ON pn.oid=p.pronamespace "
            "WHERE n.nspname=:schema AND c.relname=:table AND t.tgname=:trigger "
            "AND NOT t.tgisinternal"
        ), {"schema": schema, "table": table_name, "trigger": trigger_name})).mappings().first()
        if (
            trigger is None or trigger["tgenabled"] not in {"O", "A"} or trigger["tgtype"] != events
            or trigger["function_schema"] != schema or trigger["proname"] != function_name
            or trigger["prosrc"].strip() != body
        ):
            raise ProductSchemaError(f"The immutable product-authority trigger is missing: {trigger_name}.")


async def verify_product_schema(
    engine: AsyncEngine, *, schema: str, version: str = PRODUCT_SCHEMA_VERSION,
) -> None:
    schema = _schema(schema)
    if engine.dialect.name != "postgresql":
        raise ProductSchemaError("Existing-product application schema requires PostgreSQL.")
    metadata = application_metadata(schema, version=version)
    async with engine.connect() as connection, connection.begin():
        await connection.exec_driver_sql("SET TRANSACTION READ ONLY")
        await connection.exec_driver_sql("SET LOCAL statement_timeout = '10s'")
        for earlier, _ in MIGRATIONS:
            if earlier == version:
                break
            await _verify(
                connection, schema, application_metadata(schema, version=earlier),
                version=earlier, structure=False,
            )
        await _verify(connection, schema, metadata, version=version)


async def migrate_product_schema(
    engine: AsyncEngine, *, schema: str, source_schema: str | None = None,
    version: str = PRODUCT_SCHEMA_VERSION,
) -> str:
    schema = _schema(schema)
    if engine.dialect.name != "postgresql" or schema == source_schema:
        raise ProductSchemaError("Provision a distinct PostgreSQL native schema; never modify the product source.")
    application_metadata(schema, version=version)  # Validate before acquiring any database locks.
    authority = application_metadata(schema, version=AUTHORITY_SCHEMA_VERSION)
    async with engine.begin() as connection:
        if source_schema is not None:
            source_schema = _schema(source_schema)
            await connection.execute(text(
                "SELECT pg_advisory_xact_lock(726941, CAST(CAST(:source AS regnamespace) AS oid)::int)"
            ), {"source": source_schema})
        await connection.execute(text("SELECT pg_advisory_xact_lock(hashtext(:migration))"), {
            "migration": f"moyai-native-migration:{schema}",
        })
        await _migrate_authority(connection, schema, authority, structure=version == AUTHORITY_SCHEMA_VERSION)
        for revision, tables in MIGRATIONS[1:]:
            if version == AUTHORITY_SCHEMA_VERSION:
                break
            metadata = application_metadata(schema, version=revision)
            existing = (await connection.execute(text(
                f'SELECT version FROM "{schema}"."{RECEIPTS}" WHERE version=:version'
            ), {"version": revision})).scalar_one_or_none()
            if not existing:
                # Add only this version's tables. Never re-stamp an earlier receipt.
                if tables:
                    await connection.run_sync(lambda conn, inventory=metadata, selected=tables: inventory.create_all(
                        conn, tables=[table for table in inventory.sorted_tables if table.name in selected],
                    ))
                for table_name, column_name in sorted(COLUMN_MIGRATIONS.get(revision, ())):
                    table = metadata.tables[f"{schema}.{table_name}"]
                    dialect = postgresql.dialect()
                    declaration = str(CreateColumn(table.columns[column_name]).compile(dialect=dialect))
                    await connection.exec_driver_sql(
                        f"ALTER TABLE {dialect.identifier_preparer.format_table(table)} ADD COLUMN {declaration}"
                    )
                for name in RETIRED_TABLES.get(revision, ()):
                    # Nothing reads or writes a retired table. One that still holds rows is kept.
                    if not await connection.scalar(text(f'SELECT EXISTS (SELECT 1 FROM "{schema}"."{name}")')):
                        await connection.exec_driver_sql(f'DROP TABLE "{schema}"."{name}"')
                if revision == AUTOMATION_CONTEXT_SCHEMA_VERSION:
                    await connection.execute(text(
                        f'CREATE TRIGGER "{AUTOMATION_CONTEXT_TRIGGER}" BEFORE UPDATE '
                        f'ON "{schema}"."{AUTOMATION_CONTEXT_TABLE}" FOR EACH ROW '
                        f'EXECUTE FUNCTION "{schema}"."{GRANT_TRIGGER}"()'
                    ))
                if revision == CONTINUATION_CAPTURE_SCHEMA_VERSION:
                    await connection.execute(text(
                        f'CREATE FUNCTION "{schema}"."{CONTINUATION_CAPTURE_TRIGGER}"() RETURNS trigger '
                        "LANGUAGE plpgsql AS $$ BEGIN "
                        "RAISE EXCEPTION 'Captured product workspace evidence is immutable' USING ERRCODE='55000'; "
                        "END $$"
                    ))
                    await connection.execute(text(
                        f'CREATE TRIGGER "{CONTINUATION_CAPTURE_TRIGGER}" BEFORE UPDATE OR DELETE '
                        f'ON "{schema}"."{CONTINUATION_CAPTURE_TABLE}" FOR EACH ROW '
                        f'EXECUTE FUNCTION "{schema}"."{CONTINUATION_CAPTURE_TRIGGER}"()'
                    ))
                if revision == DRAIN_SCHEMA_VERSION:
                    from .product_drain_models import BOOTSTRAP_FINGERPRINT
                    # A fresh cutover starts drained. Never seed/repair/resume
                    # from normal startup or overwrite an existing generation.
                    await connection.execute(text(
                        f'INSERT INTO "{schema}"."{DRAIN_STATE_TABLE}" '
                        "(id,generation,paused,request_key,request_fingerprint,requested_at,"
                        "owner_pid,owner_started,source_policy) "
                        "VALUES (1,0,true,'bootstrap',:fingerprint,:stamp,NULL,NULL,NULL)"
                    ), {"fingerprint": BOOTSTRAP_FINGERPRINT, "stamp": now()})
                await connection.execute(text(
                    f'INSERT INTO "{schema}"."{RECEIPTS}" (version,manifest) VALUES (:version,:manifest)'
                ), {"version": revision, "manifest": _manifest(metadata)})
            await _verify(connection, schema, metadata, version=revision, structure=revision == version)
            if revision == version:
                break
    return version


async def _migrate_authority(connection: AsyncConnection, schema: str, metadata: MetaData, *, structure: bool) -> None:
    """The original v1 migration, with its original model inventory and receipt.

    A later version can retire a v1 table, so an installed v1 is checked by its
    receipt; the caller verifies the structure of the version it migrates to.
    """
    if await _has_table(connection, schema, RECEIPTS):
        existing = (await connection.execute(text(
            f'SELECT version FROM "{schema}"."{RECEIPTS}" WHERE version=:version'
        ), {"version": AUTHORITY_SCHEMA_VERSION})).scalar_one_or_none()
        if existing:
            await _verify(connection, schema, metadata, version=AUTHORITY_SCHEMA_VERSION, structure=structure)
            return
    await connection.execute(text(f'CREATE SCHEMA IF NOT EXISTS "{schema}"'))
    # Creates missing tables only. Width changes below are explicit ALTERs.
    await connection.run_sync(metadata.create_all)
    for table in metadata.sorted_tables:
        columns = await connection.run_sync(
            lambda conn, name=table.name: inspect(conn).get_columns(name, schema=schema)
        )
        for column in columns:
            if not _is_identity(table.name, column["name"]):
                continue
            kind = column["type"]
            if not isinstance(kind, (String, Text)):
                raise ProductSchemaError(f"Cannot automatically convert identity type in {table.name}.")
            length = kind.length
            if length is not None and length < 512:
                await connection.execute(text(
                    f'ALTER TABLE "{schema}"."{table.name}" '
                    f'ALTER COLUMN "{column["name"]}" TYPE VARCHAR(512)'
                ))
    await connection.execute(text(
        f'CREATE OR REPLACE FUNCTION "{schema}"."{GRANT_TRIGGER}"() RETURNS trigger '
        "LANGUAGE plpgsql AS $$ BEGIN "
        "IF NEW IS DISTINCT FROM OLD THEN "
        "RAISE EXCEPTION 'Admitted product authority is immutable' USING ERRCODE='23514'; "
        "END IF; RETURN NEW; END $$"
    ))
    await connection.execute(text(
        f'CREATE TRIGGER "{GRANT_TRIGGER}" BEFORE UPDATE ON "{schema}"."{GRANT_TABLE}" '
        f'FOR EACH ROW EXECUTE FUNCTION "{schema}"."{GRANT_TRIGGER}"()'
    ))
    await connection.execute(text(
        f'CREATE TABLE IF NOT EXISTS "{schema}"."{RECEIPTS}" '
        "(version VARCHAR(100) PRIMARY KEY, manifest VARCHAR(64) NOT NULL, "
        "applied_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())"
    ))
    await connection.execute(text(
        f'INSERT INTO "{schema}"."{RECEIPTS}" (version,manifest) VALUES (:version,:manifest)'
    ), {"version": AUTHORITY_SCHEMA_VERSION, "manifest": _manifest(metadata)})
    await _verify(connection, schema, metadata, version=AUTHORITY_SCHEMA_VERSION)

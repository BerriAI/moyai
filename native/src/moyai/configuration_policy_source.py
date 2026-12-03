"""Reviewed field inventory used to generate installation configuration policy.

Classify fields by their consumer, not by spelling or a secret-name heuristic.
Adding a Settings field requires an explicit classification here. Aliases are
derived from the actual model metadata, including inherited and implicit names.
Runtime and Helm consume generated JSON, without importing each other's code.
"""

from __future__ import annotations

import hashlib
import json
from typing import Literal

from pydantic import AliasChoices
from pydantic_settings import BaseSettings

Kind = Literal["public", "credential", "reference"]

KUBERNETES_PUBLIC = """
kubernetes_namespace kubernetes_image kubernetes_runtime_class kubernetes_cpu
kubernetes_memory_gib kubernetes_architecture kubernetes_startup_timeout
kubernetes_api_url kubernetes_checkpoint_prefix kubernetes_local_development
"""
KUBERNETES_REFERENCES = "kubernetes_token_file kubernetes_ca_file"

CONNECTED_PUBLIC = """
gateway_connection_mode gateway_connection_base_url gateway_connection_client_id
gateway_connection_allow_personal gateway_connection_key_source
gateway_connection_qualification
"""
CONNECTED_REFERENCES = "gateway_connection_key_file gateway_connection_ca_bundle"

PRODUCT_CREDENTIALS = """
moyai_native_encryption_key moyai_database_url object_storage_access_key_id
object_storage_secret_access_key object_storage_session_token
cloudflare_access_client_id cloudflare_access_client_secret workspace_password
workspace_member_password google_client_secret google_apps_client_secret
entra_client_secret okta_client_secret session_secret encryption_key litellm_api_key
litellm_trace_api_key lens_feedback_api_key raindrop_write_key langfuse_public_key
langfuse_secret_key langsmith_api_key braintrust_api_key substrate_api_token
substrate_signing_key modal_token_id modal_token_secret temporal_billing_api_key
temporal_api_key linear_client_secret github_client_secret github_oauth_client_secret
slack_client_secret slack_signing_secret slack_dot_client_secret
slack_dot_signing_secret notion_client_secret
"""
PRODUCT_REFERENCES = """
lambda_profile lambda_execution_role_arn substrate_token_file substrate_ca_cert
"""
PRODUCT_PUBLIC = """
data_dir moyai_core moyai_native_schema moyai_native_task_queue
moyai_native_key_format moyai_native_object_prefix moyai_native_object_format
moyai_worker_deployment moyai_worker_build_id moyai_worker_adoption_bridge
moyai_database_initialize moyai_schema_mode moyai_database_schema
moyai_database_pool_size moyai_runtime_role moyai_separate_broker
moyai_coordinator_handoff temporal_startup_timeout_seconds temporal_worker_activities
temporal_workflow_cache_size temporal_dispatch_concurrency temporal_dispatch_batch_size
sandbox_prepared_pool_size sandbox_prepared_idle_seconds bundled_skills_enabled
attachment_storage_limit_mb media_share_storage_limit_mb media_share_receipt_limit
object_storage_bucket object_storage_endpoint object_storage_region object_storage_prefix
checkpoint_dir modal_volume_name trust_modal_proxy trusted_proxy_hops public_url broker_url
cloudflare_access_team_domain cloudflare_access_audience cloudflare_access_broker_audience
cloudflare_access_ui_mode cloudflare_access_webhook_paths cloudflare_access_login
password_login_enabled google_client_id google_apps_client_id google_allowed_domains
google_admin_emails entra_tenant_id entra_client_id okta_issuer okta_client_id
okta_allowed_domains okta_admin_emails organization_name litellm_api_base
moyai_customer_org_alias litellm_spend_recovery_enabled model_context_limits
session_titles_enabled session_title_model session_title_timeout_seconds
session_title_concurrency session_title_backfill_limit memory_review_enabled
repository_context_enabled repository_context_refresh_seconds memory_review_model
memory_review_idle_seconds memory_review_timeout_seconds memory_review_backfill_limit
skill_learning_enabled skill_learning_model skill_learning_idle_seconds
skill_learning_timeout_seconds audio_transcription_model audio_transcription_prompt
litellm_trace_endpoint lens_feedback_endpoint raindrop_trace_endpoint raindrop_project_id
langfuse_base_url langfuse_tracing_environment trace_environment moyai_build_sha
langsmith_endpoint langsmith_project langsmith_workspace_id braintrust_api_url braintrust_parent
agent_model agent_harness native_web_search_models sandbox_provider lambda_region lambda_image
lambda_image_version lambda_checkpoint_bucket lambda_checkpoint_prefix lambda_egress_connector
substrate_api_url substrate_router_url substrate_atespace substrate_template substrate_egress_hosts
modal_app_name modal_vm_runtime modal_billing_enabled modal_billing_object_ids
auto_prepare_repositories hermes_revision max_concurrent_runs max_pending_runs max_parallel_agents
swarm_models max_concurrent_model_requests run_timeout_seconds snapshot_timeout_seconds
max_agent_iterations sandbox_rotation_seconds sandbox_idle_seconds codex_runtime_reuse
independent_agent_runtime temporal_enabled maintenance_drain temporal_address temporal_namespace
temporal_tls temporal_task_queue temporal_checkpoint_seconds startup_recovery_seconds
transport_recovery_seconds demo_step_seconds gitlab_allow_loopback_http linear_client_id
github_client_id github_oauth_client_id slack_client_id slack_dot_client_id slack_bot_enabled
slack_thread_chat_enabled slack_dm_enabled slack_identity_linking_enabled slack_session_users
notion_client_id
"""
NATIVE_CREDENTIALS = """
database_url encryption_key workspace_password gateway_key trace_api_key temporal_api_key
slack_signing_secret slack_bot_token artifact_access_key_id artifact_secret_access_key
artifact_session_token
"""
NATIVE_REFERENCES = "lambda_profile lambda_execution_role_arn"
NATIVE_PUBLIC = """
data_dir database_pool_size product_mode database_schema native_schema_mode administrator
gateway_url trace_endpoint trace_include_content customer_org_alias default_model model_catalog
mcp_allowed_origins temporal_address temporal_namespace temporal_queue worker_deployment
worker_build_id worker_adoption_bridge temporal_tls compress_temporal_payloads
history_continue_bytes history_continue_events worker_shutdown_seconds http_shutdown_seconds
temporal_worker_activities temporal_workflow_cache_size temporal_dispatch_concurrency
temporal_dispatch_batch_size modal_app modal_runtime sandbox_provider lambda_region lambda_image
lambda_image_version lambda_checkpoint_bucket lambda_checkpoint_prefix lambda_egress_connector
lambda_checkpoint_timeout computer_lifetime computer_idle_timeout model_request_limit
model_timeout_seconds optional_question_timeout_seconds secure_cookies public_url
calendar_watch_public_url gmail_watch_public_url gmail_watch_topic gmail_push_subscription
gmail_push_service_account slack_team_id artifact_bucket artifact_endpoint artifact_region
artifact_prefix
"""

# These inputs are read outside Settings. Keep inline credentials separate from
# credential files, profiles and workload identity references.
DIRECT_INPUTS: dict[str, dict[Kind, str]] = {
    "installer": {
        "credential": """
        MOYAI_MAINTENANCE_TOKEN POSTGRES_PASSWORD MOYAI_DB_PASSWORD TEMPORAL_PASSWORD
        """,
        "public": """
        MOYAI_INSTALL_TOPOLOGY MOYAI_INSTALLATION_ID MOYAI_INSTALL_SCOPE MOYAI_TEMPORAL_MODE
        MOYAI_TEMPORAL_REQUIRE_IDENTITY MOYAI_COLOCATED_ROLES MOYAI_BASE_PATH
        MOYAI_PRODUCT_LOCAL_REHEARSAL MOYAI_MAINTENANCE_SOCKET COMPOSE_PROJECT_NAME
        MOYAI_FLEET_PROVIDER MOYAI_FLEET_REQUIRED MOYAI_FLEET_REGISTRY_SCHEMA
        MOYAI_KUBERNETES_NAMESPACE MOYAI_KUBERNETES_POD_UID MOYAI_KUBERNETES_WORKLOAD_NAME
        MOYAI_KUBERNETES_WORKLOAD_UID MOYAI_LOCAL_FLEET_INSTANCE_ID
        MOYAI_LOCAL_FLEET_SERVICE_ID MOYAI_LOCAL_FLEET_SERVICE_NAME MOYAI_RELEASE_GENERATION
        RENDER_GIT_COMMIT RENDER_INSTANCE_ID RENDER_SERVICE_ID RENDER_SERVICE_NAME
        RENDER_MIGRATION_STAGE RENDER_EXTERNAL_URL
        """,
        "reference": "",
    },
    "sdk": {
        "credential": """
        AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_SECURITY_TOKEN
        AWS_CONTAINER_AUTHORIZATION_TOKEN MODAL_TOKEN_ID MODAL_TOKEN_SECRET PGPASSWORD
        """,
        "reference": """
        AWS_SHARED_CREDENTIALS_FILE AWS_CONFIG_FILE AWS_PROFILE AWS_DEFAULT_PROFILE AWS_CA_BUNDLE
        AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN AWS_ROLE_SESSION_NAME
        AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE AWS_CONTAINER_CREDENTIALS_FULL_URI
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI GOOGLE_APPLICATION_CREDENTIALS
        MODAL_CONFIG_PATH MODAL_PROFILE PGPASSFILE PGSERVICEFILE PGSSLROOTCERT PGSSLCERT PGSSLKEY
        """,
        "public": "AWS_REGION AWS_DEFAULT_REGION MODAL_ENVIRONMENT PGSSLMODE PGHOST PGPORT PGDATABASE PGUSER",
    },
    "child": {
        "credential": """
        WORKSPACE_RUN_TOKEN WORKSPACE_ACCESS_CLIENT_ID WORKSPACE_ACCESS_CLIENT_SECRET
        MOYAI_NATIVE_CREDENTIAL_PAYLOAD
        """,
        "public": "",
        "reference": "",
    },
}


def _names(model: type[BaseSettings], field_name: str) -> list[str]:
    field = model.model_fields[field_name]
    alias = field.validation_alias
    if isinstance(alias, AliasChoices):
        aliases = alias.choices
    elif isinstance(alias, str):
        aliases = [alias]
    elif alias is None:
        aliases = []
    else:
        raise ValueError(f"Unsupported settings alias for {model.__module__}.{field_name}.")
    names: list[str] = []
    for alias_name in aliases:
        if not isinstance(alias_name, str):
            raise TypeError(f"Unsupported settings alias for {model.__module__}.{field_name}.")
        names.append(alias_name)
    if not aliases or model.model_config.get("populate_by_name") or model.model_config.get("validate_by_name"):
        names.append(str(model.model_config.get("env_prefix", "")) + field_name)
    if model.model_config.get("case_sensitive"):
        raise ValueError("Case-sensitive Settings require an explicit policy projection update.")
    return list(dict.fromkeys(name.upper() for name in names))


def build_projection() -> dict:
    from app.config import Settings as ProductSettings

    from moyai.settings import Settings as NativeSettings

    fields = []
    for consumer, model, groups in (
        ("product", ProductSettings, {
            "public": KUBERNETES_PUBLIC + CONNECTED_PUBLIC + PRODUCT_PUBLIC,
            "credential": PRODUCT_CREDENTIALS,
            "reference": KUBERNETES_REFERENCES + " " + CONNECTED_REFERENCES + " " + PRODUCT_REFERENCES,
        }),
        ("native", NativeSettings, {
            "public": KUBERNETES_PUBLIC + CONNECTED_PUBLIC + NATIVE_PUBLIC,
            "credential": NATIVE_CREDENTIALS,
            "reference": KUBERNETES_REFERENCES + " " + CONNECTED_REFERENCES + " " + NATIVE_REFERENCES,
        }),
    ):
        classified = {}
        for kind, members in groups.items():
            for name in members.split():
                if name in classified:
                    raise ValueError(f"Duplicate configuration classification: {consumer}.{name}.")
                classified[name] = kind
        if set(classified) != set(model.model_fields):
            changed = sorted(set(classified) ^ set(model.model_fields))
            raise ValueError(f"Review configuration classification for {consumer}: {', '.join(changed)}.")
        fields.extend(
            {"consumer": consumer, "field": name, "kind": classified[name], "names": _names(model, name)}
            for name in sorted(model.model_fields)
        )
    inputs = [
        {"consumer": consumer, "kind": kind, "names": [name]}
        for consumer, groups in sorted(DIRECT_INPUTS.items())
        for kind, members in sorted(groups.items())
        for name in sorted(members.split())
    ]
    result = {"version": 1, "fields": fields, "inputs": inputs}
    fingerprint = hashlib.sha256(json.dumps(result, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return {**result, "fingerprint": fingerprint}


def projection_text() -> str:
    projection = build_projection()
    # One field per line keeps generated diffs reviewable as the inventory grows.
    lines = ['{', '  "version": 1,', f'  "fingerprint": "{projection["fingerprint"]}",']
    for index, key in enumerate(("fields", "inputs")):
        lines.append(f'  "{key}": [')
        lines.append(",\n".join("    " + json.dumps(item, sort_keys=True) for item in projection[key]))
        lines.append("  ]" + ("," if index == 0 else ""))
    return "\n".join([*lines, "}", ""])

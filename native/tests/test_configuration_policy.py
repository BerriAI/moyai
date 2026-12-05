from __future__ import annotations

import json
from pathlib import Path

import pytest
from pydantic_settings import EnvSettingsSource

from moyai.configuration_policy import (
    ConfigurationPolicyError,
    policy,
    validate_chart_config,
    validate_install_environment,
)
from moyai.configuration_policy_source import build_projection, projection_text


def test_packaged_projections_are_current_and_identical():
    root = Path(__file__).resolve().parents[2]
    expected = projection_text()
    assert (root / "native/src/moyai/configuration-policy.json").read_text() == expected
    assert (root / "charts/moyai/files/config-policy.json").read_text() == expected
    assert json.loads(expected) == build_projection()


def test_inventory_covers_real_settings_aliases():
    from app.config import Settings as Product

    from moyai.settings import Settings as Native

    models = {"product": Product, "native": Native}
    for item in policy()["fields"]:
        model = models[item["consumer"]]
        source = EnvSettingsSource(model)
        # Compare metadata projection against the installed settings parser,
        # including inherited fields and populate_by_name aliases.
        actual = {name.upper() for _, name, _ in source._extract_field_info(
            model.model_fields[item["field"]], item["field"],
        )}
        assert set(item["names"]) == actual


CREDENTIALS = sorted({
    name for item in (*policy()["fields"], *policy()["inputs"])
    if item["kind"] == "credential" for name in item["names"]
})


def test_implicit_sensitive_aliases_are_classified_as_credentials():
    assert {
        "DATABASE_URL", "GATEWAY_KEY", "TRACE_API_KEY", "ARTIFACT_ACCESS_KEY_ID",
        "ARTIFACT_SECRET_ACCESS_KEY", "ARTIFACT_SESSION_TOKEN",
        "MOYAI_MAINTENANCE_TOKEN", "AWS_CONTAINER_AUTHORIZATION_TOKEN",
        "SUBSTRATE_SIGNING_KEY", "TEMPORAL_BILLING_API_KEY",
    }.issubset(CREDENTIALS)


@pytest.mark.parametrize("name", CREDENTIALS)
@pytest.mark.parametrize("casing", [str, str.lower, str.title])
def test_all_credential_aliases_are_forbidden_before_generated_merge(name, casing):
    supplied = casing(name)
    with pytest.raises(ConfigurationPolicyError) as failure:
        validate_chart_config({supplied: "private-sentinel-password"}, {name: ""})
    assert name in str(failure.value)
    assert "private-sentinel-password" not in str(failure.value)
    # The runtime gets these credentials from Secrets; it must accept them.
    validate_install_environment({supplied: "private-sentinel-password"})


def test_empty_generated_temporal_key_is_allowed():
    validate_chart_config({"TEMPORAL_WORKER_ACTIVITIES": 30}, {"TEMPORAL_API_KEY": ""})
    with pytest.raises(ConfigurationPolicyError, match="TEMPORAL_API_KEY"):
        validate_chart_config({"TEMPORAL_API_KEY": ""}, {"TEMPORAL_API_KEY": ""})


@pytest.mark.parametrize("value", ["private-sentinel", False, 3])
def test_conflicting_case_variants_fail_without_values(value):
    with pytest.raises(ConfigurationPolicyError, match="case variants") as failure:
        validate_chart_config({"TEMPORAL_ADDRESS": value, "temporal_address": "other"}, {})
    assert "private-sentinel" not in str(failure.value)
    with pytest.raises(ConfigurationPolicyError, match="case variants"):
        validate_install_environment({"LITELLM_API_KEY": "one", "litellm_api_key": "two"})


def test_equal_case_duplicates_public_scalars_and_provider_references_work():
    values = {
        "FEATURE_ENABLED": False, "MAX_PARALLEL_AGENTS": 12,
        "AWS_PROFILE": "test", "AWS_WEB_IDENTITY_TOKEN_FILE": "/run/identity/token",
        "MODAL_CONFIG_PATH": "/run/identity/modal.toml",
        "SUBSTRATE_TOKEN_FILE": "/run/identity/substrate", "LAMBDA_EXECUTION_ROLE_ARN": "role",
        "TEMPORAL_NAMESPACE": "installation", "temporal_namespace": "installation",
    }
    validate_chart_config(values, {"TEMPORAL_NAMESPACE": "installation"})
    validate_install_environment({"LITELLM_API_KEY": "equal", "litellm_api_key": "equal"})


@pytest.mark.parametrize(("canonical", "alternate"), [
    ("MOYAI_PUBLIC_URL", "PUBLIC_URL"),
    ("MOYAI_DATABASE_URL", "DATABASE_URL"),
    ("MOYAI_NATIVE_DATABASE_SCHEMA", "DATABASE_SCHEMA"),
    ("MOYAI_ARTIFACT_BUCKET", "ARTIFACT_BUCKET"),
    ("KUBERNETES_SANDBOX_IMAGE", "KUBERNETES_IMAGE"),
])
def test_authoritative_fields_reject_conflicting_alternate_aliases(canonical, alternate):
    with pytest.raises(ConfigurationPolicyError, match=alternate) as failure:
        validate_install_environment(
            {alternate: "private-sentinel-dsn"}, {canonical: "generated"},
        )
    assert "private-sentinel-dsn" not in str(failure.value)
    validate_install_environment({alternate: "generated"}, {canonical: "generated"})


def test_canonical_override_compatibility_does_not_allow_case_bypass():
    validate_chart_config({"MOYAI_PUBLIC_URL": "overwritten"}, {"MOYAI_PUBLIC_URL": "generated"})
    validate_install_environment({"MOYAI_PUBLIC_URL": "overwritten"}, {"MOYAI_PUBLIC_URL": "generated"})
    for validator in (validate_chart_config, validate_install_environment):
        with pytest.raises(ConfigurationPolicyError, match="MOYAI_PUBLIC_URL"):
            validator({"moyai_public_url": "overwritten"}, {"MOYAI_PUBLIC_URL": "generated"})


def test_ordinary_alias_precedence_remains_with_the_settings_consumer():
    aliases = {"MOYAI_MODEL": "one", "AGENT_MODEL": "two", "MOYAI_MODAL_APP": "one", "MODAL_APP_NAME": "two"}
    validate_chart_config(aliases, {})
    validate_install_environment(aliases)
    from moyai.settings import Settings

    assert Settings(_env_file=None, **aliases).default_model == "one"


@pytest.mark.parametrize("values", [
    {"bad\nprivate-sentinel": "x"}, {"LIST": ["private-sentinel"]}, {"OBJECT": {"private-sentinel": "x"}},
])
def test_invalid_config_errors_do_not_echo_values(values):
    with pytest.raises(ConfigurationPolicyError) as failure:
        validate_chart_config(values, {})
    assert "private-sentinel" not in str(failure.value)

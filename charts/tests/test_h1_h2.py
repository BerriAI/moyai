"""Public chart contracts: rendering is supplementary to actual application E2E."""
import hashlib
import itertools
import json
import shutil
import subprocess
import tarfile
from pathlib import Path

import pytest
import yaml

from test_chart import CHART, ROOT, named, render

EXTERNAL_SQL = {
    "host": "temporal-db.example.internal",
    "port": 5544,
    "database": "temporal-history",
    "visibilityDatabase": "temporal-visibility",
    "user": "temporal-runtime",
    "passwordSecretRef": {"name": "temporal-sql", "key": "password"},
    "tls": {"caSecretRef": {"name": "temporal-sql-ca", "key": "root.crt"}},
}


def render_values(tmp_path, values, *, chart=CHART, example="bundled", extra=()):
    overlay = tmp_path / "values.yaml"
    overlay.write_text(yaml.safe_dump(values))
    example_args = ["-f", str(CHART / f"ci/{example}.yaml")] if example else []
    return subprocess.run(
        ["helm", "template", "test", str(chart), *example_args,
         "-f", str(overlay), *extra],
        capture_output=True, text=True,
    )


def objects(result):
    assert result.returncode == 0, result.stderr
    return [obj for obj in yaml.safe_load_all(result.stdout) if obj]


def failure(result, message):
    assert result.returncode != 0
    assert message in result.stderr
    assert "private-sentinel" not in result.stderr + result.stdout


@pytest.mark.parametrize("example", ["bundled", "external"])
def test_default_objects_preserve_baseline_except_consumer_rollout_hashes(example):
    # Captured from verified main before this change. Checksums are the intentional
    # WP2/WP4 change; H2 must not change anything else when all its values are empty.
    rendered = render(example)
    for obj in rendered:
        if obj["kind"] == "Deployment":
            metadata = obj["spec"]["template"]["metadata"]
            metadata.get("annotations", {}).pop("checksum/config", None)
            if not metadata.get("annotations"):
                metadata.pop("annotations", None)
    expected = json.loads((Path(__file__).parent / "fixtures/default-manifests.json").read_text())
    assert hashlib.sha256(json.dumps(rendered, sort_keys=True).encode()).hexdigest() == (
        expected["without_rollout_annotations"][example]
    )


def test_labels_and_placement_are_independent_and_do_not_change_selectors(tmp_path):
    values = {
        "commonLabels": {"example.com/team": "customer", "override": "common", "empty": ""},
        "application": {"labels": {"override": "app"}},
        "nodeSelector": {"moyai.ai/pool": "app"},
        "tolerations": [{"key": "dedicated", "operator": "Exists", "effect": "NoSchedule"}],
        "affinity": {"nodeAffinity": {"preferredDuringSchedulingIgnoredDuringExecution": []}},
        "temporal": {"labels": {"override": "temporal"}, "nodeSelector": {"pool": "temporal"}},
        "postgresql": {"labels": {"override": "postgres"}, "nodeSelector": {"pool": "postgres"}},
    }
    actual, baseline = objects(render_values(tmp_path, values)), render()
    for name, label, selector in [
        ("test-moyai", "app", {"moyai.ai/pool": "app"}),
        ("test-moyai-temporal", "temporal", {"pool": "temporal"}),
        ("test-moyai-postgres", "postgres", {"pool": "postgres"}),
    ]:
        deployment = named(actual, "Deployment", name)
        before = named(baseline, "Deployment", name)
        extra = dict(values["commonLabels"], override=label)
        assert deployment["metadata"]["labels"] == extra
        assert deployment["spec"]["template"]["metadata"]["labels"] == {
            **before["spec"]["template"]["metadata"]["labels"], **extra,
        }
        assert deployment["spec"]["selector"] == before["spec"]["selector"]
        assert deployment["spec"]["template"]["spec"]["nodeSelector"] == selector
        if label != "app":
            assert "tolerations" not in deployment["spec"]["template"]["spec"]
            assert "affinity" not in deployment["spec"]["template"]["spec"]
    assert [o for o in actual if o["kind"] != "Deployment"] == [
        o for o in baseline if o["kind"] != "Deployment"
    ]


@pytest.mark.parametrize("key,value", [
    ("A_B.Name", "A_b.1-2"), ("example.com/" + "a" * 63, ""), ("a", "a" * 63),
    ("a" * 253 + "/Name", "valid"),
])
def test_kubernetes_label_edge_cases_are_supported(tmp_path, key, value):
    objects(render_values(tmp_path, {"commonLabels": {key: value}}))


@pytest.mark.parametrize("labels", [
    {"": "x"}, {"/name": "x"}, {"name/": "x"}, {"a/b/c": "x"}, {"Upper.example/name": "x"},
    {"a" * 254 + "/name": "x"}, {"name": ".bad"}, {"name": "a" * 64}, {"a" * 64: "x"},
    {"name": True}, {"name": 3}, {"name": None}, {"a..b/name": "x"},
])
def test_invalid_labels_cannot_be_hidden_by_component_override(tmp_path, labels):
    result = render_values(tmp_path, {"commonLabels": labels, "application": {"labels": {"name": "valid"}}})
    assert result.returncode != 0


@pytest.mark.parametrize("key", [
    "app", "app.kubernetes.io/instance", "app.kubernetes.io/component",
    "pod-template-hash", "moyai.ai/role", "moyai.ai/ingress",
])
@pytest.mark.parametrize("component", ["commonLabels", "application", "temporal", "postgresql"])
def test_reserved_labels_fail_even_on_disabled_workloads(tmp_path, key, component):
    values = {component: {key: "x"} if component == "commonLabels" else {"labels": {key: "x"}}}
    failure(render_values(tmp_path, values, example="external"), "reserved workload label")


@pytest.mark.parametrize("field,value", [
    ("nodeSelector", {"pool": False}),
    ("nodeSelector", {"Bad.Prefix/key": "x"}),
    ("tolerations", {"key": "wrong-shape"}),
    ("tolerations", [{"operator": "NotEqual"}]),
    ("affinity", {"unknown": {}}),
])
def test_placement_rejects_invalid_shapes(tmp_path, field, value):
    assert render_values(tmp_path, {"temporal": {field: value}}).returncode != 0


@pytest.mark.parametrize("postgres,bundled,remote,mode", list(itertools.product(
    [False, True], [False, True], [False, True], ["singlePod", "externalFleets"],
)))
def test_persistence_topology_matrix(tmp_path, postgres, bundled, remote, mode):
    result = render_values(tmp_path, {
        "postgresql": {"enabled": postgres},
        "temporal": {"bundled": bundled, "address": "external:7233",
                     "persistence": EXTERNAL_SQL if remote else None},
        "application": {"mode": mode, "fleetIngress": "stable"},
    })
    valid = (bundled and mode == "singlePod") if remote else (not bundled or postgres)
    if not valid:
        assert result.returncode != 0
        return
    rendered = objects(result)
    assert bool([o for o in rendered if o["kind"] == "Deployment" and o["metadata"]["name"] == "test-moyai-postgres"]) == postgres
    if not bundled:
        return
    pod = named(rendered, "Deployment", "test-moyai-temporal")["spec"]["template"]["spec"]
    assert ("initContainers" in pod) == (not remote)
    if remote:
        env = {e["name"]: e for e in pod["containers"][0]["env"]}
        assert env["DB_PORT"]["value"] == "5544"
        assert env["PGPASSWORD"]["valueFrom"]["secretKeyRef"] == EXTERNAL_SQL["passwordSecretRef"]
        assert "POSTGRES_PWD" not in env
        assert env["DBNAME"]["value"] == EXTERNAL_SQL["database"]
        assert env["VISIBILITY_DBNAME"]["value"] == EXTERNAL_SQL["visibilityDatabase"]
        assert env["POSTGRES_USER"]["value"] == EXTERNAL_SQL["user"]
        assert env["POSTGRES_SEEDS"]["value"] == EXTERNAL_SQL["host"]
        assert "envFrom" not in pod["containers"][0]
        volumes = {v["name"]: v for v in pod["volumes"]}
        assert volumes["sql-ca"]["secret"] == {
            "secretName": "temporal-sql-ca", "items": [{"key": "root.crt", "path": "ca.crt"}],
        }
        assert "scripts" not in volumes
        config = named(rendered, "ConfigMap", "test-moyai-temporal-config")["data"]["postgres.yaml"]
        assert config == (CHART / "files/temporal-postgres.yaml").read_text()
        app = named(rendered, "Deployment", "test-moyai")["spec"]["template"]["spec"]
        assert [c["name"] for c in app["initContainers"]] == ["permissions", "initialize-temporal"]
        assert "temporal-sql" not in json.dumps(app)
        assert named(rendered, "ConfigMap", "test-moyai-config")["data"]["MOYAI_TEMPORAL_REQUIRE_IDENTITY"] == "true"


HA_APPLICATION = {"mode": "highAvailability", "highAvailability": {"installationSecret": "activated"}}


def test_replicated_bundled_temporal_spreads_across_nodes_for_a_highly_available_application(tmp_path):
    temporal = {"bundled": True, "replicas": 2, "persistence": EXTERNAL_SQL}
    rendered = objects(render_values(tmp_path, {
        "postgresql": {"enabled": False}, "temporal": temporal, "application": HA_APPLICATION,
    }))
    deployment = named(rendered, "Deployment", "test-moyai-temporal")["spec"]
    selector = deployment["selector"]
    assert deployment["replicas"] == 2
    assert deployment["strategy"] == {"type": "RollingUpdate", "rollingUpdate": {"maxUnavailable": 0, "maxSurge": 1}}
    constraints = deployment["template"]["spec"]["topologySpreadConstraints"]
    assert {c["topologyKey"] for c in constraints} == {"topology.kubernetes.io/zone", "kubernetes.io/hostname"}
    assert all(c["labelSelector"] == selector and c["maxSkew"] == 1 and c["minDomains"] == 2
               and c["whenUnsatisfiable"] == "DoNotSchedule" for c in constraints)
    assert named(rendered, "PodDisruptionBudget", "test-moyai-temporal")["spec"] == {
        "maxUnavailable": 1, "selector": selector,
    }
    assert named(rendered, "Service", "test-moyai-temporal")["spec"]["selector"] == selector["matchLabels"]
    assert named(rendered, "ConfigMap", "test-moyai-config")["data"]["TEMPORAL_ADDRESS"] == "test-moyai-temporal:7233"
    # Servers race to store their configured cluster address; it must not vary by pod.
    native = named(rendered, "ConfigMap", "test-moyai-temporal-config")["data"]["postgres.yaml"]
    assert "env " not in native[native.index("clusterMetadata:"):native.index("dcRedirectionPolicy:")]

    single = objects(render_values(tmp_path, {
        "postgresql": {"enabled": False}, "temporal": {**temporal, "replicas": 1},
    }))
    deployment = named(single, "Deployment", "test-moyai-temporal")["spec"]
    assert deployment["replicas"] == 1 and deployment["strategy"] == {"type": "Recreate"}
    assert "topologySpreadConstraints" not in deployment["template"]["spec"]
    assert not [o for o in single if o["kind"] == "PodDisruptionBudget"]


@pytest.mark.parametrize("values,message", [
    ({"temporal": {"bundled": True, "replicas": 1, "persistence": EXTERNAL_SQL}, "application": HA_APPLICATION},
     "temporal.replicas of at least 2"),
    ({"temporal": {"bundled": True, "replicas": 2, "persistence": EXTERNAL_SQL}, "application": HA_APPLICATION,
      "postgresql": {"enabled": True}}, "external highly available PostgreSQL"),
    ({"temporal": {"bundled": True, "replicas": 2}, "postgresql": {"enabled": True}},
     "temporal.replicas above 1 requires temporal.persistence"),
    ({"temporal": {"bundled": True, "replicas": 0, "persistence": EXTERNAL_SQL}}, "/temporal/replicas"),
])
def test_replicated_bundled_temporal_rejects_a_single_point_of_failure(tmp_path, values, message):
    failure(render_values(tmp_path, {"postgresql": {"enabled": False}, **values}), message)


@pytest.mark.parametrize("change", [
    {"host": "https://db"}, {"host": "db:5432"}, {"host": "user@db"}, {"host": "::1"},
    {"host": "999.1.2.3"}, {"port": 0}, {"port": 65536}, {"port": "5432"},
    {"database": ""}, {"database": "a" * 64}, {"database": "é" * 32},
    {"database": "bad\0name"}, {"database": "temporal-visibility"}, {"user": ""},
    {"passwordSecretRef": {"name": "bad/secret", "key": "password"}},
    {"passwordSecretRef": {"name": "good", "key": ""}},
    {"passwordSecretRef": {"name": "good", "key": "..data"}},
    {"host": "a" * 64 + ".internal"},
    {"passwordSecretRef": {"name": "good"}},
    {"password": "private-sentinel"}, {"tls": None},
    {"tls": {"caSecretRef": {"name": "ca", "key": "ca.crt"}, "insecureSkipVerify": True}},
])
def test_remote_persistence_rejects_bad_contracts_without_leaking_credentials(tmp_path, change):
    persistence = {**EXTERNAL_SQL, **change}
    result = render_values(tmp_path, {"temporal": {"persistence": persistence}})
    assert result.returncode != 0
    assert "private-sentinel" not in result.stdout + result.stderr


def test_database_identifiers_are_serialized_instead_of_shell_interpolated(tmp_path):
    unusual = {'database': 'history"\\ name-é', 'visibilityDatabase': "visibility';$(){}", 'user': "quoted' role"}
    result = render_values(tmp_path, {"temporal": {"persistence": {**EXTERNAL_SQL, **unusual}}})
    env = named(objects(result), "Deployment", "test-moyai-temporal")["spec"]["template"]["spec"]["containers"][0]["env"]
    actual = {entry["name"]: entry.get("value") for entry in env}
    assert actual["DBNAME"] == unusual["database"]
    assert actual["POSTGRES_USER"] == unusual["user"]
    assert actual["VISIBILITY_DBNAME"] == unusual["visibilityDatabase"]


@pytest.mark.parametrize("field", ["database", "visibilityDatabase"])
@pytest.mark.parametrize("character", ["%", "?", "#", *map(chr, range(32)), "\x7f"],
                         ids=lambda character: f"codepoint-{ord(character):02x}")
def test_remote_database_uri_incompatibility_fails_early_without_echoing_values(tmp_path, field, character):
    persistence = {**EXTERNAL_SQL, field: "private-sentinel" + character + "name"}
    result = render_values(tmp_path, {"temporal": {"persistence": persistence}})
    failure(result, f"temporal.persistence.{field}: pinned Temporal 1.32.1 PostgreSQL plugin")
    assert "ASCII controls (0x00-0x1f) or DEL (0x7f)" in result.stderr


@pytest.mark.parametrize("field,env_name", [("database", "DBNAME"), ("visibilityDatabase", "VISIBILITY_DBNAME")])
@pytest.mark.parametrize("database", [
    " leading and trailing space ", 'quote"and\\backslash', "single'quote",
    "plus+slash/at@colon:semi;", "shell$(){}&=[]!", "unicode-é-数据库",
    ".dot-name_", "unicode-space\u00a0\u2028", "é" * 31,
])
def test_remote_database_compatible_punctuation_and_unicode_remain_literal(tmp_path, field, env_name, database):
    result = render_values(tmp_path, {"temporal": {"persistence": {**EXTERNAL_SQL, field: database}}})
    env = named(objects(result), "Deployment", "test-moyai-temporal")["spec"]["template"]["spec"]["containers"][0]["env"]
    assert next(entry["value"] for entry in env if entry["name"] == env_name) == database


def test_suspension_only_changes_owned_replica_count(tmp_path):
    before = render()
    actual = objects(render_values(tmp_path, {"application": {"suspended": True}}))
    application = named(actual, "Deployment", "test-moyai")
    assert application["spec"]["replicas"] == 0
    application["spec"]["replicas"] = 1
    assert actual == before
    failure(render_values(tmp_path, {"application": {
        "mode": "externalFleets", "fleetIngress": "stable", "suspended": True,
    }}), "application.suspended requires")


POLICY = json.loads((CHART / "files/config-policy.json").read_text())
CREDENTIALS = sorted({name for group in POLICY["fields"] + POLICY["inputs"]
                      if group["kind"] == "credential" for name in group["names"]})


@pytest.mark.parametrize("credential", CREDENTIALS)
def test_every_projected_credential_name_is_rejected_before_render(tmp_path, credential):
    result = render_values(tmp_path, {"config": {credential.lower(): "private-sentinel"}})
    failure(result, "credential input")


@pytest.mark.parametrize("config,message", [
    ({"TEMPORAL_API_KEY": ""}, "credential input"),
    ({"TEMPORAL_NAMESPACE": "first", "temporal_namespace": "private-sentinel"}, "case variants"),
    ({"moyai_public_url": "private-sentinel"}, "chart-owned MOYAI_PUBLIC_URL"),
    ({"PUBLIC_URL": "private-sentinel"}, "chart-owned MOYAI_PUBLIC_URL"),
    ({"bad\nprivate-sentinel": "x"}, "invalid environment key"),
    ({"LIST": ["private-sentinel"]}, "non-null scalar"),
    ({"OBJECT": {"private-sentinel": "x"}}, "non-null scalar"),
])
def test_configuration_validation_happens_before_merge(tmp_path, config, message):
    failure(render_values(tmp_path, {"config": config}), message)


def test_ordinary_aliases_equal_case_duplicates_and_public_scalars_remain_supported(tmp_path):
    config = {
        "MOYAI_MODEL": "first", "AGENT_MODEL": "second",
        "MOYAI_MODAL_APP": "first", "MODAL_APP_NAME": "second",
        "AWS_PROFILE": "customer", "AWS_WEB_IDENTITY_TOKEN_FILE": "/run/token",
        "MODAL_CONFIG_PATH": "/run/modal.toml", "SUBSTRATE_TOKEN_FILE": "/run/substrate",
        "FEATURE_ENABLED": False, "MAX_PARALLEL_AGENTS": 3,
        "MOYAI_PUBLIC_URL": "overwritten", "moyai_public_url": "overwritten",
        "PUBLIC_URL": "https://gateway.example.com/moyai",
    }
    data = named(objects(render_values(tmp_path, {"config": config})), "ConfigMap", "test-moyai-config")["data"]
    assert data["MOYAI_MODEL"] == "first" and data["AGENT_MODEL"] == "second"
    assert data["FEATURE_ENABLED"] == "false" and data["MAX_PARALLEL_AGENTS"] == "3"
    assert data["MOYAI_PUBLIC_URL"] == "https://gateway.example.com/moyai"
    assert "moyai_public_url" not in data
    assert data["TEMPORAL_API_KEY"] == ""


def test_authority_is_conditional_on_the_generated_environment(tmp_path):
    values = {"config": {"KUBERNETES_IMAGE": "a-user-setting"}}
    objects(render_values(tmp_path, values))
    values["kubernetesSandbox"] = {"enabled": True, "image": "example/workspace@sha256:" + "a" * 64}
    failure(render_values(tmp_path, values, extra=("--kube-version", "1.36.0")), "chart-owned KUBERNETES_SANDBOX_IMAGE")
    values["config"]["KUBERNETES_IMAGE"] = values["kubernetesSandbox"]["image"]
    objects(render_values(tmp_path, values, extra=("--kube-version", "1.36.0")))


def test_consumer_checksums_do_not_roll_unrelated_dependencies(tmp_path):
    copied = tmp_path / "chart"
    shutil.copytree(CHART, copied)
    before = objects(render_values(tmp_path, {}, chart=copied))

    def hashes(rendered):
        return {o["metadata"]["name"]: o["spec"]["template"]["metadata"].get("annotations", {})
                for o in rendered if o["kind"] == "Deployment"}

    base = hashes(before)
    assert base["test-moyai-postgres"] == {}
    (copied / "files/postgres-init.sh").write_text("# changed init script\n")
    assert hashes(objects(render_values(tmp_path, {}, chart=copied))) == base
    changed = hashes(objects(render_values(tmp_path, {"config": {"MAX_PARALLEL_AGENTS": 4}}, chart=copied)))
    assert changed["test-moyai"] != base["test-moyai"]
    assert changed["test-moyai-temporal"] == base["test-moyai-temporal"]
    # SQL template changes roll Temporal alone; labels/ConfigMap metadata do not
    # accidentally become another consumer's checksum input.
    remote = {"temporal": {"persistence": EXTERNAL_SQL}}
    initial = hashes(objects(render_values(tmp_path, remote, chart=copied)))
    with (copied / "files/temporal-postgres.yaml").open("a") as stream:
        stream.write("# new template revision\n")
    changed = hashes(objects(render_values(tmp_path, remote, chart=copied)))
    assert changed["test-moyai"] == initial["test-moyai"]
    assert changed["test-moyai-temporal"] != initial["test-moyai-temporal"]
    policy = copied / "files/config-policy.json"
    content = json.loads(policy.read_text())
    content["fingerprint"] = "f" * 64
    policy.write_text(json.dumps(content))
    updated = hashes(objects(render_values(tmp_path, remote, chart=copied)))
    assert updated["test-moyai"] != changed["test-moyai"]
    assert updated["test-moyai-temporal"] == changed["test-moyai-temporal"]


def test_label_and_secret_reference_changes_only_roll_their_consumers(tmp_path):
    values = {"temporal": {"persistence": EXTERNAL_SQL}}
    baseline = objects(render_values(tmp_path, values))
    original = {o["metadata"]["name"]: o for o in baseline if o["kind"] == "Deployment"}
    for overlay, affected in [
        ({"runtimeSecret": "runtime-v2"}, {"test-moyai"}),
        ({"databaseSecret": "database-v2"}, {"test-moyai", "test-moyai-postgres"}),
        ({"temporal": {"persistence": {**EXTERNAL_SQL,
          "passwordSecretRef": {"name": "temporal-sql-v2", "key": "password"}}}}, {"test-moyai-temporal"}),
        ({"temporal": {"persistence": {**EXTERNAL_SQL,
          "tls": {"caSecretRef": {"name": "temporal-ca-v2", "key": "ca.crt"}}}}}, {"test-moyai-temporal"}),
        ({"temporal": {"persistence": EXTERNAL_SQL, "labels": {"example.com/team": "changed"}}},
         {"test-moyai-temporal"}),
    ]:
        changed = objects(render_values(tmp_path, {**values, **overlay}))
        actual = {o["metadata"]["name"] for o in changed if o["kind"] == "Deployment"
                  and o["spec"]["template"] != original[o["metadata"]["name"]]["spec"]["template"]}
        assert actual == affected


def test_extracted_release_package_keeps_native_template_policy_and_render_contract(tmp_path):
    output = tmp_path / "package"
    digest, revision = "sha256:" + "a" * 64, "b" * 40
    subprocess.run(["python3", str(ROOT / "scripts/build_helm_bundle.py"), "--digest", digest,
                    "--revision", revision, "--output", str(output)], check=True, capture_output=True)
    with tarfile.open(next(output.glob("*.tgz"))) as bundle:
        bundle.extractall(output, filter="data")
    extracted = output / "moyai"
    assert (extracted / "files/config-policy.json").read_bytes() == (CHART / "files/config-policy.json").read_bytes()
    result = render_values(tmp_path, {
        "temporal": {"bundled": True, "persistence": EXTERNAL_SQL},
        "postgresql": {"enabled": False}}, chart=extracted, example=None)
    app = named(objects(result), "Deployment", "test-moyai")["spec"]["template"]["spec"]
    assert all(container["image"].endswith(digest) for container in app["initContainers"])
    assert yaml.safe_load((extracted / "Chart.yaml").read_text())["appVersion"] == revision
    failure(render_values(tmp_path, {"config": {"GATEWAY_KEY": "private-sentinel"}}, chart=extracted),
            "credential input")

"""The standalone Helm Job shares the canonical application Pod settings."""
import copy
import shutil

import pytest

from test_chart import CHART, named, render
from test_h1_h2 import EXTERNAL_SQL, failure, objects, render_values

SHOW_JOB = ("--show-only", "templates/maintenance.yaml", "--namespace", "customer")


@pytest.fixture
def values():
    return {
        "temporal": {"persistence": EXTERNAL_SQL},
        "application": {"suspended": True, "labels": {"example.com/component": "customer-app"}},
        "maintenance": {"enabled": True, "name": "customer-upgrade", "operation": "apply-upgrade"},
        "commonLabels": {"example.com/team": "customer"},
        "nodeSelector": {"moyai.ai/pool": "application"},
        "tolerations": [{"key": "application", "operator": "Exists"}],
        "affinity": {"podAntiAffinity": {}},
        "imagePullSecrets": [{"name": "registry"}],
        "serviceAccount": {"name": "customer-app", "create": False},
        "persistence": {"existingClaim": "customer-state"},
        "brokerUrl": "https://broker.example.test/moyai",
    }


def test_default_chart_has_no_maintenance_job():
    assert not any(obj["kind"] == "Job" for obj in render())


def test_job_shares_application_settings_without_starting_any_role(tmp_path, values):
    manifests = objects(render_values(tmp_path, values, extra=("--namespace", "customer")))
    rendered = named(manifests, "Job", "customer-upgrade")
    source = named(manifests, "Deployment", "test-moyai")["spec"]["template"]
    template = rendered["spec"]["template"]
    for key in ("serviceAccountName", "securityContext", "automountServiceAccountToken",
                "nodeSelector", "tolerations", "affinity", "imagePullSecrets",
                "terminationGracePeriodSeconds"):
        assert template["spec"][key] == source["spec"][key]
    assert template["metadata"]["annotations"] == source["metadata"]["annotations"]
    container, = template["spec"]["containers"]
    initializer = next(c for c in source["spec"]["initContainers"] if c["name"] == "initialize-temporal")
    for key in ("image", "imagePullPolicy", "env", "envFrom", "securityContext", "resources"):
        assert container[key] == initializer[key]
    assert container["command"] == [
        "/app/.venv/bin/python", "-m", "moyai.deployment", "apply-upgrade", "--require-temporal-identity",
    ]
    assert container["volumeMounts"] == [{"name": "state", "mountPath": "/data"}]
    assert template["spec"]["volumes"] == [{
        "name": "state", "persistentVolumeClaim": {"claimName": "customer-state"},
    }]
    assert "initContainers" not in template["spec"]
    assert not {"ports", "readinessProbe", "startupProbe", "lifecycle"} & container.keys()
    assert template["spec"]["restartPolicy"] == "Never"
    assert rendered["spec"]["backoffLimit"] == 0
    assert rendered["spec"]["activeDeadlineSeconds"] == 1800
    assert rendered["spec"]["completions"] == rendered["spec"]["parallelism"] == 1
    assert "ttlSecondsAfterFinished" not in rendered["spec"]
    assert "helm.sh/hook" not in rendered["metadata"].get("annotations", {})
    assert rendered["metadata"]["namespace"] == "customer"
    labels = template["metadata"]["labels"]
    assert labels["example.com/team"] == "customer"
    assert labels["example.com/component"] == "customer-app"
    assert labels["app.kubernetes.io/component"] == "moyai-maintenance"
    for service in (obj for obj in manifests if obj["kind"] == "Service"):
        assert not all(labels.get(key) == value for key, value in service["spec"]["selector"].items())


def test_show_only_emits_exactly_the_standalone_job(tmp_path, values):
    job, = objects(render_values(tmp_path, values, extra=SHOW_JOB))
    all_objects = objects(render_values(tmp_path, values, extra=("--namespace", "customer")))
    assert job == named(all_objects, "Job", "customer-upgrade")


@pytest.mark.parametrize("recipe", ["source", "target"])
def test_verification_has_explicit_private_manifest_and_recipe(tmp_path, values, recipe):
    values["maintenance"].update(operation="verify-checkpoint",
                                 manifest="/data/checkpoints/upgrade/manifest.json", recipe=recipe)
    job, = objects(render_values(tmp_path, values, extra=SHOW_JOB))
    command = job["spec"]["template"]["spec"]["containers"][0]["command"]
    assert command[-4:] == ["--manifest", "/data/checkpoints/upgrade/manifest.json", "--recipe", recipe]


@pytest.mark.parametrize("sandbox_enabled", [False, True])
@pytest.mark.parametrize("operation", ["recover-setup", "apply-upgrade", "verify-checkpoint"])
def test_only_recovery_preserves_canonical_sandbox_api_projection(tmp_path, values, sandbox_enabled, operation):
    values["maintenance"]["operation"] = operation
    if operation == "verify-checkpoint":
        values["maintenance"].update(manifest="/data/checkpoints/manifest.json", recipe="source")
    values["kubernetesSandbox"] = {
        "enabled": sandbox_enabled, "image": "example/workspace@sha256:" + "c" * 64,
    }
    resources = objects(render_values(tmp_path, values, extra=("--kube-version", "1.36.0")))
    source = named(resources, "Deployment", "test-moyai")["spec"]["template"]["spec"]
    initializer = next(c for c in source["initContainers"] if c["name"] == "initialize-temporal")
    pod = named(resources, "Job", "customer-upgrade")["spec"]["template"]["spec"]
    assert pod["automountServiceAccountToken"] is False
    volumes = {volume["name"]: volume for volume in pod["volumes"]}
    mounts = {mount["name"]: mount for mount in pod["containers"][0]["volumeMounts"]}
    expected = {"state", "kubernetes-api"} if sandbox_enabled and operation == "recover-setup" else {"state"}
    assert set(volumes) == set(mounts) == expected
    if "kubernetes-api" in expected:
        assert mounts["kubernetes-api"] == next(m for m in initializer["volumeMounts"] if m["name"] == "kubernetes-api")
        assert volumes["kubernetes-api"] == next(v for v in source["volumes"] if v["name"] == "kubernetes-api")


@pytest.mark.parametrize("change,message", [
    ({"operation": "resume"}, "maintenance.operation"),
    ({"operation": "activate"}, "maintenance.operation"),
    ({"operation": "initialize-temporal"}, "maintenance.operation"),
    ({"operation": ""}, "offline operation"),
    ({"name": ""}, "maintenance.name is required"),
    ({"name": "invalid/name"}, "maintenance.name"),
    ({"name": "x" * 64}, "maintenance.name"),
    ({"operation": "verify-checkpoint", "manifest": "/data/../other/file", "recipe": "source"}, "under /data"),
    ({"operation": "verify-checkpoint", "manifest": "/elsewhere/manifest", "recipe": "source"}, "under /data"),
    ({"operation": "verify-checkpoint", "manifest": "/data", "recipe": "source"}, "under /data"),
    ({"operation": "verify-checkpoint", "manifest": "/data/file\n", "recipe": "source"}, "under /data"),
    ({"operation": "verify-checkpoint", "manifest": "/data/manifest"}, "requires maintenance.recipe"),
    ({"recipe": "source"}, "only valid"),
    ({"manifest": "/data/manifest"}, "only valid"),
    ({"deadlineSeconds": 0}, "maintenance.deadlineSeconds"),
    ({"deadlineSeconds": 86401}, "maintenance.deadlineSeconds"),
])
def test_online_operations_and_ambiguous_inputs_fail(tmp_path, values, change, message):
    values["maintenance"].update(change)
    result = render_values(tmp_path, values, extra=SHOW_JOB)
    assert result.returncode != 0
    # Helm 3 uses dotted schema paths; Helm 4 uses JSON pointers.
    assert message in result.stderr or message.replace(".", "/") in result.stderr


@pytest.mark.parametrize("change", [
    {"application": {"suspended": False}},
    {"application": {"mode": "externalFleets", "fleetIngress": "fleet", "suspended": False}},
    {"temporal": {"persistence": None}},
])
def test_job_requires_suspended_single_pod_remote_mode(tmp_path, values, change):
    for section, fields in change.items():
        values[section].update(fields)
    result = render_values(tmp_path, values, extra=SHOW_JOB)
    assert result.returncode != 0
    assert "maintenance requires" in result.stderr or "temporal.persistence requires" in result.stderr


def test_namespace_and_immutable_image_are_required(tmp_path, values):
    failure(render_values(tmp_path, values, extra=("--show-only", "templates/maintenance.yaml",
                                                "--namespace", "invalid/namespace")),
            "maintenance namespace")
    values["image"] = {"digest": ""}
    result = render_values(tmp_path, values, extra=SHOW_JOB)
    assert result.returncode != 0
    assert "image.digest" in result.stderr or "/image/digest" in result.stderr


def test_default_state_claim_and_custom_deadline(tmp_path, values):
    values.pop("persistence")
    values["maintenance"]["deadlineSeconds"] = 600
    job, = objects(render_values(tmp_path, values, extra=SHOW_JOB))
    assert job["spec"]["activeDeadlineSeconds"] == 600
    assert job["spec"]["template"]["spec"]["volumes"] == [{
        "name": "state", "persistentVolumeClaim": {"claimName": "test-moyai-state"},
    }]


def test_widened_application_selector_cannot_admit_maintenance(tmp_path, values):
    chart = tmp_path / "chart"
    shutil.copytree(CHART, chart)
    helpers = chart / "templates/_helpers.tpl"
    # Exercise the guard independently of how each application mode builds its selector.
    source = helpers.read_text().replace('define "moyai.applicationSelector"', 'define "test.originalSelector"')
    helpers.write_text(source + '\n{{- define "moyai.applicationSelector" -}}'
                       '{{- dict "app.kubernetes.io/instance" .Release.Name | toJson -}}{{- end -}}\n')
    failure(render_values(tmp_path, values, chart=chart, extra=SHOW_JOB), "route traffic")


def test_enabling_job_does_not_change_suspended_application(tmp_path, values):
    before = copy.deepcopy(values)
    before["maintenance"] = {"enabled": False}
    app_before = named(objects(render_values(tmp_path, before)), "Deployment", "test-moyai")
    app_after = named(objects(render_values(tmp_path, values)), "Deployment", "test-moyai")
    assert app_before == app_after

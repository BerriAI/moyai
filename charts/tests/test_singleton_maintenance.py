"""Maintenance rendering must use the same chart Pod interface as application startup."""
import copy
import importlib.util
import subprocess
import sys

import pytest
import yaml

from test_chart import ROOT, named
from test_h1_h2 import EXTERNAL_SQL, objects, render_values

SCRIPT = ROOT / "scripts/render-singleton-maintenance.py"
spec = importlib.util.spec_from_file_location("singleton_maintenance", SCRIPT)
renderer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(renderer)


@pytest.fixture
def manifests(tmp_path):
    return objects(render_values(tmp_path, {
        "temporal": {"persistence": EXTERNAL_SQL},
        "application": {"suspended": True, "labels": {"example.com/component": "customer-app"}},
        "commonLabels": {"example.com/team": "customer"},
        "nodeSelector": {"moyai.ai/pool": "application"},
        "tolerations": [{"key": "application", "operator": "Exists"}],
        "affinity": {"podAntiAffinity": {}},
        "imagePullSecrets": [{"name": "registry"}],
        "serviceAccount": {"name": "customer-app", "create": False},
        "persistence": {"existingClaim": "customer-state"},
    }))


def job(manifests, **overrides):
    return renderer.render_job(manifests, **{
        "deployment": "test-moyai", "namespace": "customer", "name": "customer-upgrade",
        "operation": "apply-upgrade", **overrides,
    })


def test_offline_job_derives_config_and_identity_without_starting_any_role(manifests):
    before = copy.deepcopy(manifests)
    rendered = job(manifests)
    template = rendered["spec"]["template"]
    source = named(manifests, "Deployment", "test-moyai")["spec"]["template"]
    assert manifests == before
    for key in ("serviceAccountName", "securityContext", "automountServiceAccountToken",
                "nodeSelector", "tolerations", "affinity", "imagePullSecrets"):
        assert template["spec"][key] == source["spec"][key]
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
    assert template["spec"]["restartPolicy"] == "Never"
    assert rendered["spec"]["backoffLimit"] == 0
    assert rendered["spec"]["activeDeadlineSeconds"] == 1800
    labels = template["metadata"]["labels"]
    assert labels["example.com/team"] == "customer"
    assert labels["example.com/component"] == "customer-app"
    assert labels["app.kubernetes.io/component"] == "moyai-maintenance"
    for service in (o for o in manifests if o["kind"] == "Service"):
        assert not all(labels.get(k) == v for k, v in service["spec"]["selector"].items())


def test_manifest_verification_uses_source_image_and_explicit_private_manifest(manifests):
    rendered = job(manifests, operation="verify-checkpoint",
                   manifest="/data/checkpoints/upgrade/manifest.json", recipe="source")
    command = rendered["spec"]["template"]["spec"]["containers"][0]["command"]
    assert command[-4:] == ["--manifest", "/data/checkpoints/upgrade/manifest.json", "--recipe", "source"]


@pytest.mark.parametrize("sandbox_enabled", [False, True])
@pytest.mark.parametrize("operation", ["recover-setup", "apply-upgrade", "verify-checkpoint"])
def test_only_recovery_preserves_the_canonical_sandbox_api_projection(tmp_path, sandbox_enabled, operation):
    resources = objects(render_values(tmp_path, {
        "temporal": {"persistence": EXTERNAL_SQL}, "application": {"suspended": True},
        "kubernetesSandbox": {"enabled": sandbox_enabled, "image": "example/workspace@sha256:" + "c" * 64},
    }, extra=("--kube-version", "1.36.0")))
    source = named(resources, "Deployment", "test-moyai")["spec"]["template"]["spec"]
    initializer = next(container for container in source["initContainers"] if container["name"] == "initialize-temporal")
    extra = {"manifest": "/data/checkpoints/manifest.json", "recipe": "source"} if operation == "verify-checkpoint" else {}
    pod = job(resources, operation=operation, **extra)["spec"]["template"]["spec"]
    assert pod["automountServiceAccountToken"] is False
    assert pod["serviceAccountName"] == source["serviceAccountName"]
    volumes = {volume["name"]: volume for volume in pod["volumes"]}
    mounts = {mount["name"]: mount for mount in pod["containers"][0]["volumeMounts"]}
    expected = {"state", "kubernetes-api"} if sandbox_enabled and operation == "recover-setup" else {"state"}
    assert set(volumes) == expected
    assert set(mounts) == expected
    if "kubernetes-api" in expected:
        assert mounts["kubernetes-api"] == next(mount for mount in initializer["volumeMounts"]
                                                 if mount["name"] == "kubernetes-api")
        assert volumes["kubernetes-api"] == next(volume for volume in source["volumes"]
                                                  if volume["name"] == "kubernetes-api")
        projection = volumes["kubernetes-api"]["projected"]["sources"]
        assert any("serviceAccountToken" in entry for entry in projection)
        assert any(entry.get("configMap", {}).get("name") == "kube-root-ca.crt" for entry in projection)


@pytest.mark.parametrize("change,message", [
    ({"operation": "resume"}, "Only offline"),
    ({"operation": "activate"}, "Only offline"),
    ({"operation": "initialize-temporal"}, "Only offline"),
    ({"operation": "verify-checkpoint", "manifest": "/data/../other/file", "recipe": "source"}, "under /data"),
    ({"operation": "verify-checkpoint", "manifest": "/data/manifest"}, "requires recipe"),
    ({"recipe": "source"}, "only valid"),
    ({"deadline_seconds": 0}, "deadline-seconds"),
    ({"namespace": "invalid/namespace"}, "DNS labels"),
])
def test_online_operations_and_ambiguous_inputs_fail(manifests, change, message):
    with pytest.raises(ValueError, match=message):
        job(manifests, **change)


def test_renderer_refuses_unsuspended_and_service_selected_pods(manifests):
    app = named(manifests, "Deployment", "test-moyai")
    app["spec"]["replicas"] = 1
    with pytest.raises(ValueError, match="suspended"):
        job(manifests)
    app["spec"]["replicas"] = 0
    named(manifests, "Service", "test-moyai")["spec"]["selector"].pop("app.kubernetes.io/component")
    with pytest.raises(ValueError, match="route traffic"):
        job(manifests)


def test_cli_outputs_only_the_job_and_rejects_invalid_yaml_without_input(manifests):
    command = [sys.executable, str(SCRIPT), "--deployment", "test-moyai", "--namespace", "customer",
               "--name", "customer-upgrade", "--operation", "apply-upgrade"]
    result = subprocess.run(command, input=yaml.safe_dump_all(manifests), capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert list(yaml.safe_load_all(result.stdout)) == [job(manifests)]
    failed = subprocess.run(command, input="private-sentinel: [", capture_output=True, text=True)
    assert failed.returncode == 2 and "private-sentinel" not in failed.stderr

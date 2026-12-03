"""Maintenance renders directly from the exact release archive using Helm."""
import importlib.util
import tarfile

import pytest
import yaml

from test_chart import CHART, ROOT, named
from test_h1_h2 import EXTERNAL_SQL, objects, render_values

SPEC = importlib.util.spec_from_file_location("maintenance_package", ROOT / "scripts/build_helm_bundle.py")
PACKAGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PACKAGE)


@pytest.fixture(scope="module")
def packaged_chart(tmp_path_factory):
    output = tmp_path_factory.mktemp("maintenance-release")
    digest, revision = "sha256:" + "d" * 64, "e" * 40
    PACKAGE.build(CHART, output, digest, revision)
    archive, = output.glob("moyai-*.tgz")
    with tarfile.open(archive) as bundle:
        assert not any(name.startswith("moyai/scripts/") for name in bundle.getnames())
        for name in ("templates/maintenance.yaml", "templates/_helpers.tpl"):
            assert bundle.extractfile("moyai/" + name).read() == (CHART / name).read_bytes()
        assert yaml.safe_load(bundle.extractfile("moyai/Chart.yaml"))["appVersion"] == revision
        assert yaml.safe_load(bundle.extractfile("moyai/values.yaml"))["image"]["digest"] == digest
    return archive, digest


@pytest.mark.parametrize("operation", ["apply-upgrade", "recover-setup", "verify-checkpoint"])
@pytest.mark.parametrize("sandbox_enabled", [False, True])
def test_packaged_native_job_matches_packaged_application(tmp_path, packaged_chart, operation, sandbox_enabled):
    chart, digest = packaged_chart
    values = yaml.safe_load((CHART / "ci/bundled.yaml").read_text())
    values.pop("image")
    maintenance = {"enabled": True, "name": "packaged-maintenance", "operation": operation}
    if operation == "verify-checkpoint":
        maintenance.update(manifest="/data/checkpoints/manifest.json", recipe="source")
    values.update({
        "application": {"suspended": True},
        "maintenance": maintenance,
        "temporal": {"bundled": True, "persistence": EXTERNAL_SQL},
        "nodeSelector": {"example.com/pool": "maintenance"},
        "kubernetesSandbox": {"enabled": sandbox_enabled, "image": "example/workspace@sha256:" + "c" * 64},
    })
    options = ("--kube-version", "1.36.0", "--namespace", "packaged")
    manifests = objects(render_values(tmp_path, values, chart=chart, example=None, extra=options))
    job, = objects(render_values(tmp_path, values, chart=chart, example=None,
                                extra=(*options, "--show-only", "templates/maintenance.yaml")))
    assert job == named(manifests, "Job", "packaged-maintenance")
    assert job["metadata"]["namespace"] == "packaged"
    pod = job["spec"]["template"]["spec"]
    initializer = next(c for c in named(manifests, "Deployment", "test-moyai")["spec"]["template"]["spec"]["initContainers"]
                       if c["name"] == "initialize-temporal")
    container, = pod["containers"]
    assert container["image"] == initializer["image"]
    assert container["image"].endswith("@" + digest)
    assert container["envFrom"] == initializer["envFrom"]
    assert container["command"][3:5] == [operation, "--require-temporal-identity"]
    assert pod["nodeSelector"] == values["nodeSelector"]
    assert job["spec"]["template"]["metadata"]["labels"]["app.kubernetes.io/component"] == "moyai-maintenance"
    api_required = sandbox_enabled and operation == "recover-setup"
    assert any(m["name"] == "kubernetes-api" for m in container["volumeMounts"]) == api_required
    assert any(v["name"] == "kubernetes-api" for v in pod["volumes"]) == api_required

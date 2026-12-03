"""Release consumers can run the renderer shipped inside their exact chart."""
import importlib.util
import shutil
import subprocess
import sys
import tarfile

import pytest
import yaml

from test_chart import CHART, ROOT, named
from test_h1_h2 import EXTERNAL_SQL, objects, render_values

SPEC = importlib.util.spec_from_file_location("maintenance_package", ROOT / "scripts/build_helm_bundle.py")
PACKAGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PACKAGE)
RELEASE_FILES = {"render-singleton-maintenance.py", "requirements-singleton-maintenance.txt"}


@pytest.fixture(scope="module")
def packaged_chart(tmp_path_factory):
    output = tmp_path_factory.mktemp("maintenance-release")
    digest, revision = "sha256:" + "d" * 64, "e" * 40
    PACKAGE.build(CHART, output, digest, revision)
    archive, = output.glob("moyai-*.tgz")
    with tarfile.open(archive) as bundle:
        names = {name for name in bundle.getnames() if name.startswith("moyai/scripts/")}
        assert names == {f"moyai/scripts/{name}" for name in RELEASE_FILES}
        for name in RELEASE_FILES:
            member = bundle.getmember(f"moyai/scripts/{name}")
            assert member.isfile() and member.mode == 0o644
            assert bundle.extractfile(member).read() == (ROOT / "scripts" / name).read_bytes()
        bundle.extractall(output / "extracted", filter="data")
    chart = output / "extracted/moyai"
    assert yaml.safe_load((chart / "Chart.yaml").read_text())["appVersion"] == revision
    assert yaml.safe_load((chart / "values.yaml").read_text())["image"]["digest"] == digest
    assert not (CHART / "scripts").exists()
    return chart, digest


@pytest.mark.parametrize("operation,extra", [
    ("apply-upgrade", []),
    ("recover-setup", []),
    ("verify-checkpoint", ["--manifest", "/data/checkpoints/manifest.json", "--recipe", "source"]),
])
@pytest.mark.parametrize("sandbox_enabled", [False, True])
def test_extracted_helper_executes_against_its_packaged_chart(tmp_path, packaged_chart, operation, extra, sandbox_enabled):
    chart, digest = packaged_chart
    values = yaml.safe_load((CHART / "ci/bundled.yaml").read_text())
    values.pop("image")
    values.update({
        "application": {"suspended": True},
        "temporal": {"bundled": True, "persistence": EXTERNAL_SQL},
        "nodeSelector": {"example.com/pool": "maintenance"},
        "kubernetesSandbox": {"enabled": sandbox_enabled, "image": "example/workspace@sha256:" + "c" * 64},
    })
    rendered = render_values(tmp_path, values, chart=chart, example=None, extra=("--kube-version", "1.36.0"))
    manifests = objects(rendered)
    result = subprocess.run([
        sys.executable, str(chart / "scripts/render-singleton-maintenance.py"),
        "--deployment", "test-moyai", "--namespace", "packaged",
        "--name", "packaged-maintenance", "--operation", operation, *extra,
    ], input=rendered.stdout, capture_output=True, text=True, cwd=chart.parent)
    assert result.returncode == 0, result.stderr
    job = yaml.safe_load(result.stdout)
    assert job["kind"] == "Job"
    pod = job["spec"]["template"]["spec"]
    initializer = next(container for container in named(manifests, "Deployment", "test-moyai")["spec"]["template"]["spec"]["initContainers"]
                       if container["name"] == "initialize-temporal")
    container, = pod["containers"]
    assert container["image"] == initializer["image"]
    assert container["image"].endswith("@" + digest)
    assert container["envFrom"] == initializer["envFrom"]
    assert container["command"][3:] == [operation, "--require-temporal-identity", *extra]
    assert pod["nodeSelector"] == values["nodeSelector"]
    assert job["spec"]["template"]["metadata"]["labels"]["app.kubernetes.io/component"] == "moyai-maintenance"
    api_required = sandbox_enabled and operation == "recover-setup"
    assert any(mount["name"] == "kubernetes-api" for mount in container["volumeMounts"]) == api_required
    assert any(volume["name"] == "kubernetes-api" for volume in pod["volumes"]) == api_required


@pytest.mark.parametrize("filename", sorted(RELEASE_FILES))
@pytest.mark.parametrize("failure", ["missing", "symlink"])
def test_packaging_rejects_missing_or_indirect_renderer_inputs(tmp_path, filename, failure):
    source = tmp_path / "charts/moyai"
    shutil.copytree(CHART, source)
    runtime = tmp_path / "native/src/moyai/configuration-policy.json"
    runtime.parent.mkdir(parents=True)
    shutil.copyfile(CHART / "files/config-policy.json", runtime)
    scripts = tmp_path / "scripts"
    scripts.mkdir()
    for name in RELEASE_FILES:
        shutil.copyfile(ROOT / "scripts" / name, scripts / name)
    invalid = scripts / filename
    invalid.unlink()
    if failure == "symlink":
        invalid.symlink_to(ROOT / "scripts" / filename)
    with pytest.raises(ValueError, match="Missing regular release input"):
        PACKAGE.build(source, tmp_path / "output", "sha256:" + "d" * 64, "e" * 40)
    assert not (tmp_path / "output").exists()

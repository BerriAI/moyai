"""Packaging must not separate the application and Helm configuration policy."""

import importlib.util
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("build_helm_bundle", ROOT / "scripts/build_helm_bundle.py")
assert SPEC is not None and SPEC.loader is not None
PACKAGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PACKAGE)


@pytest.mark.parametrize("failure", ["different", "corrupt", "missing"])
def test_packaging_rejects_stale_or_incomplete_policy_before_writing_output(tmp_path, failure):
    chart = tmp_path / "charts/moyai"
    chart_policy = chart / "files/config-policy.json"
    runtime_policy = tmp_path / "native/src/moyai/configuration-policy.json"
    for path in (chart_policy, runtime_policy):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes((ROOT / "charts/moyai/files/config-policy.json").read_bytes())
    if failure == "different":
        runtime_policy.write_text("{}")
    elif failure == "missing":
        runtime_policy.unlink()
    else:
        body = json.loads(chart_policy.read_text())
        body["fingerprint"] = "0" * 64
        for path in (chart_policy, runtime_policy):
            path.write_text(json.dumps(body))
    with pytest.raises(ValueError, match="configuration policy"):
        PACKAGE.build(chart, tmp_path / "output", "sha256:" + "1" * 64, "2" * 40)
    assert not (tmp_path / "output").exists()


def test_package_accepts_matching_application_policy():
    PACKAGE.verify_configuration_policy(ROOT / "charts/moyai")

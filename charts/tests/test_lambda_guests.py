import pytest
from test_chart import CHART, named, render
from test_h1_h2 import failure, render_values


def test_split_installation_only_delivers_guest_supervisor_keys_to_worker():
    objects = render("external", "test", "-f", str(CHART / "examples/lambda-guest.yaml"))
    pod = named(objects, "Deployment", "test-moyai")["spec"]["template"]["spec"]
    config = named(objects, "ConfigMap", "test-moyai-config")["data"]
    assert config["MOYAI_INSTALL_TOPOLOGY"] == "split" and config["SANDBOX_PROVIDER"] == "lambda"
    assert config["TEMPORAL_ADDRESS"] != config["MOYAI_GUEST_TEMPORAL_ADDRESS"]
    keys = {"MOYAI_GUEST_TEMPORAL_ADMIN_KEY", "MOYAI_GUEST_TEMPORAL_SIGNING_KEY"}
    assert not (config.keys() & keys)
    for container in [*pod["initContainers"], *pod["containers"]]:
        refs = {entry["name"]: entry.get("valueFrom", {}).get("secretKeyRef", {})
                for entry in container.get("env", []) if entry["name"] in keys}
        expected = {key: {"name": "moyai-guest-supervisor", "key": key} for key in keys}
        assert refs == (expected if container["name"] == "worker" else {})


@pytest.mark.parametrize("mode", ["singlePod", "externalFleets"])
def test_rejects_shared_supervisor_secret(tmp_path, mode):
    failure(render_values(tmp_path, {"application": {"mode": mode, "fleetIngress": "stable"},
                                     "lambdaGuest": {"supervisorSecret": "moyai-runtime"}}),
            "must be separate")


def test_external_fleet_gets_a_reference_without_a_second_application_deployment():
    objects = render("external", "test", "-f", str(CHART / "examples/lambda-guest.yaml"),
                     "--set", "application.mode=externalFleets,application.fleetIngress=stable")
    config = named(objects, "ConfigMap", "test-moyai-config")
    assert config["metadata"]["annotations"]["moyai.ai/lambda-guest-supervisor-secret"] == "moyai-guest-supervisor"
    assert config["data"]["SANDBOX_PROVIDER"] == "lambda"
    assert config["data"]["MOYAI_GUEST_TEMPORAL_ADDRESS"] != config["data"]["TEMPORAL_ADDRESS"]
    assert not any(obj["kind"] in {"Deployment", "Secret"} for obj in objects)
    assert named(objects, "Service", "test-moyai")["spec"]["selector"] == {"moyai.ai/ingress": "stable"}

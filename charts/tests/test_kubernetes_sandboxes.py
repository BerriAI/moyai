"""Installation contracts for the opt-in Kubernetes sandbox backend."""
import subprocess

import pytest
from test_chart import named, render

IMAGE = "ghcr.io/berriai/moyai-workspace@sha256:" + "a" * 64


def sandboxes(*settings):
    return render(
        "bundled", "sandbox", "--kube-version", "1.36.0",
        "--set", "kubernetesSandbox.enabled=true",
        "--set-string", "kubernetesSandbox.image=" + IMAGE, *settings,
    )


@pytest.mark.parametrize(("runtime_class", "resolvers"), [
    ("isolated-sandbox", ["kube-dns"]),
    ("gvisor", ["kube-dns", "node-local-dns"]),
])
def test_dns_egress_is_scoped_to_system_resolvers(runtime_class, resolvers):
    objects = sandboxes("--set-string", f"kubernetesSandbox.runtimeClass={runtime_class}")
    policy = named(objects, "NetworkPolicy", "sandbox-moyai-computers")
    dns = policy["spec"]["egress"][0]
    assert dns["ports"] == [{"protocol": "UDP", "port": 53}, {"protocol": "TCP", "port": 53}]
    assert dns["to"] == [
        {
            "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "kube-system"}},
            "podSelector": {"matchLabels": {"k8s-app": resolver}},
        }
        for resolver in resolvers
    ]


def test_sandboxes_are_scoped_away_from_the_application_and_capped_by_quota():
    objects = sandboxes()
    namespace = "sandbox-moyai-sandboxes"
    quota = named(objects, "ResourceQuota", "sandbox-moyai-computers")
    assert quota["metadata"]["annotations"]["helm.sh/resource-policy"] == "keep"
    assert quota["metadata"]["namespace"] == namespace
    assert quota["spec"]["hard"] == {
        "pods": "10", "requests.cpu": "20", "limits.cpu": "20",
        "requests.memory": "84480Mi", "limits.memory": "84480Mi",
        "requests.ephemeral-storage": "200Gi", "limits.ephemeral-storage": "200Gi",
    }
    role = named(objects, "Role", "sandbox-moyai-computers")
    assert role["metadata"]["namespace"] == namespace
    assert not any("*" in str(rule) or "exec" in str(rule) or "patch" in str(rule) for rule in role["rules"])
    assert next(rule for rule in role["rules"] if rule["resources"] == ["pods"])["verbs"] == ["get", "list"]
    binding = named(objects, "RoleBinding", "sandbox-moyai-computers")
    assert binding["subjects"] == [{"kind": "ServiceAccount", "name": "sandbox-moyai", "namespace": "default"}]


def test_projected_api_credential_can_be_read_by_the_trusted_nonroot_worker():
    objects = sandboxes()
    pod = named(objects, "Deployment", "sandbox-moyai")["spec"]["template"]["spec"]
    assert pod["automountServiceAccountToken"] is False
    volume = next(v for v in pod["volumes"] if v["name"] == "kubernetes-api")["projected"]
    assert volume["defaultMode"] == 0o644
    assert volume["sources"][0]["serviceAccountToken"]["expirationSeconds"] == 3600
    worker = next(c for c in pod["containers"] if c["name"] == "worker")
    assert any(v["name"] == "kubernetes-api" and v["readOnly"] for v in worker["volumeMounts"])
    proxy = next(c for c in pod["containers"] if c["name"] == "proxy")
    assert all(v["name"] != "kubernetes-api" for v in proxy["volumeMounts"])


def test_network_policy_denies_other_sandboxes_private_networks_and_metadata():
    resource = named(sandboxes(), "NetworkPolicy", "sandbox-moyai-computers")
    assert resource["metadata"]["annotations"]["helm.sh/resource-policy"] == "keep"
    policy = resource["spec"]
    assert policy["podSelector"] == {} and policy["policyTypes"] == ["Ingress", "Egress"]
    allowed, = policy["ingress"][0]["from"]
    assert allowed["namespaceSelector"]["matchLabels"]["kubernetes.io/metadata.name"] == "default"
    assert allowed["podSelector"]["matchLabels"]["app.kubernetes.io/instance"] == "sandbox"
    internet = policy["egress"][1]
    assert "169.254.0.0/16" in internet["to"][0]["ipBlock"]["except"]
    assert "10.0.0.0/8" in internet["to"][0]["ipBlock"]["except"]
    assert {p["port"] for p in internet["ports"]} == {80, 443}


def test_provider_and_isolation_cannot_be_disabled_by_extra_environment_config():
    config = named(sandboxes(
        "--set", "kubernetesSandbox.runtimeClass=null",
        "--set", "kubernetesSandbox.gvisorPodOverhead=null",
        "--set-string", "config.SANDBOX_PROVIDER=modal",
        "--set-string", "config.KUBERNETES_SANDBOX_RUNTIME_CLASS=runc",
        "--set-string", "config.KUBERNETES_SANDBOX_LOCAL_DEVELOPMENT=true",
    ), "ConfigMap", "sandbox-moyai-config")["data"]
    assert config["SANDBOX_PROVIDER"] == "kubernetes"
    assert config["KUBERNETES_SANDBOX_RUNTIME_CLASS"] == "isolated-sandbox"
    assert config["KUBERNETES_SANDBOX_LOCAL_DEVELOPMENT"] == "false"
    assert config["KUBERNETES_SANDBOX_IMAGE"] == IMAGE
    assert config["KUBERNETES_CHECKPOINT_PREFIX"] == "moyai/kubernetes"


@pytest.mark.parametrize(("overhead", "cpu", "memory"), [
    ([], "20", "81920Mi"),
    (["--set", "kubernetesSandbox.gvisorPodOverhead.cpuMillis=125",
      "--set", "kubernetesSandbox.gvisorPodOverhead.memoryMiB=64"], "21250m", "82560Mi"),
])
def test_gvisor_render_selects_one_class_and_budgets_admitted_pods(overhead, cpu, memory):
    objects = sandboxes(
        "--kube-version", "1.34.12-gke.100", "--set-string", "kubernetesSandbox.runtimeClass=gvisor",
        "--set-string", "config.KUBERNETES_SANDBOX_RUNTIME_CLASS=runc", *overhead,
    )
    config = named(objects, "ConfigMap", "sandbox-moyai-config")["data"]
    assert config["KUBERNETES_SANDBOX_RUNTIME_CLASS"] == "gvisor"
    assert config["KUBERNETES_SANDBOX_LOCAL_DEVELOPMENT"] == "false"
    role = named(objects, "ClusterRole", "default-sandbox-moyai-sandbox-runtime")
    assert role["rules"] == [{"apiGroups": ["node.k8s.io"], "resources": ["runtimeclasses"],
                              "resourceNames": ["gvisor"], "verbs": ["get"]}]
    hard = named(objects, "ResourceQuota", "sandbox-moyai-computers")["spec"]["hard"]
    assert hard["limits.cpu"] == hard["requests.cpu"] == cpu
    assert hard["limits.memory"] == hard["requests.memory"] == memory
    assert hard["pods"] == "10"


@pytest.mark.parametrize("override", [
    ("--kube-version", "1.34.12"),
    ("--set-string", "kubernetesSandbox.runtimeClass=runc"),
    ("--set-string", "kubernetesSandbox.image=workspace:latest"),
    ("--set-string", "kubernetesSandbox.namespace=default"),
    ("--set", "kubernetesSandbox.cpu=3"),
    ("--set", "kubernetesSandbox.memoryGiB=7"),
    ("--set", "kubernetesSandbox.maxActive=0"),
    ("--set-string", "kubernetesSandbox.checkpointPrefix=../another"),
    ("--set-string", "application.mode=externalFleets"),
])
def test_invalid_installations_fail_before_they_create_resources(override):
    with pytest.raises(subprocess.CalledProcessError):
        sandboxes(*override)


def test_disabled_backend_keeps_existing_installations_free_of_sandbox_permissions():
    objects = render()
    assert not any(obj["kind"] in {"Role", "RoleBinding", "ClusterRole", "ClusterRoleBinding", "NetworkPolicy", "ResourceQuota"}
                   for obj in objects)
    config = named(objects, "ConfigMap", "test-moyai-config")["data"]
    assert "KUBERNETES_SANDBOX_IMAGE" not in config


def test_external_fleet_preserves_ingress_and_binds_only_the_named_trusted_fleet():
    objects = sandboxes(
        "--set", "application.mode=externalFleets",
        "--set", "application.fleetIngress=stable-ingress",
        "--set", "kubernetesSandbox.externalFleet=qualified-fleet",
        "--set", "serviceAccount.create=false",
        "--set", "serviceAccount.name=fleet-runtime",
    )
    assert not any(o["kind"] == "Deployment" and o["metadata"]["name"] == "sandbox-moyai" for o in objects)
    assert not any(o["kind"] == "ServiceAccount" for o in objects)
    service = named(objects, "Service", "sandbox-moyai")
    assert service["spec"]["selector"] == {"moyai.ai/ingress": "stable-ingress"}
    allowed, = named(objects, "NetworkPolicy", "sandbox-moyai-computers")["spec"]["ingress"][0]["from"]
    assert allowed == {
        "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "default"}},
        "podSelector": {
            "matchLabels": {"moyai.ai/fleet": "qualified-fleet"},
            "matchExpressions": [{"key": "moyai.ai/role", "operator": "In",
                                  "values": ["api", "broker", "coordinator", "worker"]}],
        },
    }
    for kind, name in (
        ("RoleBinding", "sandbox-moyai-computers"),
        ("ClusterRoleBinding", "default-sandbox-moyai-sandbox-runtime"),
    ):
        assert named(objects, kind, name)["subjects"] == [
            {"kind": "ServiceAccount", "name": "fleet-runtime", "namespace": "default"},
        ]
    assert named(objects, "ConfigMap", "sandbox-moyai-config")["data"]["SANDBOX_PROVIDER"] == "kubernetes"


@pytest.mark.parametrize("fleet", ["", "UpperCase", "a/b", "a" * 65])
def test_external_fleet_cannot_render_with_an_ambiguous_identity(fleet):
    with pytest.raises(subprocess.CalledProcessError):
        sandboxes("--set", "application.mode=externalFleets", "--set", "application.fleetIngress=stable-ingress",
                  "--set-string", "kubernetesSandbox.externalFleet=" + fleet)


def test_single_pod_cannot_select_an_unrelated_fleet_for_sandbox_network_access():
    with pytest.raises(subprocess.CalledProcessError):
        sandboxes("--set", "kubernetesSandbox.externalFleet=unrelated")

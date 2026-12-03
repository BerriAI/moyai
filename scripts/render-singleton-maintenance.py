"""Render one offline maintenance Job from a suspended, packaged Helm manifest.

This is a rendering adapter, not an executor or a live ownership check. Drain the
installation, await all old Pods and volume attachments, then apply the Job.
"""
from __future__ import annotations

import argparse
import copy
import re
import sys
from pathlib import PurePosixPath

import yaml

OPERATIONS = ("apply-upgrade", "recover-setup", "verify-checkpoint")


def render_job(
    manifests: list[dict],
    *,
    deployment: str,
    namespace: str,
    name: str,
    operation: str,
    manifest: str | None = None,
    recipe: str | None = None,
    deadline_seconds: int = 1800,
) -> dict:
    """Derive the selected app image/env/placement; never copy role startup."""
    for value in (name, namespace):
        if len(value) > 63 or not re.fullmatch(r"[a-z0-9]([-a-z0-9]*[a-z0-9])?", value):
            raise ValueError("Job name and namespace must be DNS labels of at most 63 characters.")
    if operation not in OPERATIONS:
        raise ValueError("Only offline apply-upgrade, recover-setup and verify-checkpoint are supported.")
    if not 1 <= deadline_seconds <= 86400:
        raise ValueError("deadline-seconds must be between 1 and 86400.")
    command_args = [operation, "--require-temporal-identity"]
    if operation == "verify-checkpoint":
        path = PurePosixPath(manifest or "")
        if (not path.is_relative_to("/data") or ".." in path.parts
                or any(c in (manifest or "") for c in "\r\n\0") or str(path) == "/data"):
            raise ValueError("Checkpoint manifest must be an absolute file path under /data.")
        if recipe not in ("source", "target"):
            raise ValueError("verify-checkpoint requires recipe source or target.")
        command_args += ["--manifest", str(path), "--recipe", recipe]
    elif manifest is not None or recipe is not None:
        raise ValueError("manifest and recipe are only valid for verify-checkpoint.")

    candidates = [obj for obj in manifests if obj.get("kind") == "Deployment"
                  and obj.get("metadata", {}).get("name") == deployment]
    if len(candidates) != 1:
        raise ValueError("Select exactly one chart-owned application Deployment.")
    source = candidates[0]
    if source["metadata"].get("namespace", namespace) != namespace:
        raise ValueError("Maintenance namespace must match the rendered application.")
    if source["spec"].get("replicas") != 0:
        raise ValueError("Render application.suspended=true before preparing offline maintenance.")
    template = copy.deepcopy(source["spec"]["template"])
    labels = template["metadata"].get("labels", {})
    if labels.get("app.kubernetes.io/component") != "moyai":
        raise ValueError("The selected Deployment is not the chart-owned singleton application.")
    pod = template["spec"]
    initializers = [container for container in pod.get("initContainers", [])
                    if container.get("name") == "initialize-temporal"]
    if len(initializers) != 1:
        raise ValueError("Use the matching H1-capable packaged chart and application image.")
    container = initializers[0]
    command = container.get("command", [])
    if len(command) != 4 or command[1:] != ["-m", "moyai.deployment", "initialize-temporal"]:
        raise ValueError("The canonical initializer does not use the supported deployment entrypoint.")
    if not re.fullmatch(r".+@sha256:[a-f0-9]{64}", container.get("image", "")):
        raise ValueError("Maintenance requires the canonical immutable application image.")
    container["name"] = "maintenance"
    container["command"] = command[:3] + command_args
    # Setup recovery runs provider checks with the canonical API token and CA.
    # Other offline operations need neither API access nor the ingress marker.
    excluded_mounts = {"ingress"}
    if operation != "recover-setup":
        excluded_mounts.add("kubernetes-api")
    container["volumeMounts"] = [
        mount for mount in container.get("volumeMounts", [])
        if mount["name"] not in excluded_mounts
    ]
    if not any(mount["name"] == "state" and mount["mountPath"] == "/data"
               for mount in container["volumeMounts"]):
        raise ValueError("The canonical initializer must mount the private state at /data.")
    for key in ("args", "ports", "startupProbe", "readinessProbe", "livenessProbe", "lifecycle"):
        container.pop(key, None)
    volumes = {mount["name"] for mount in container["volumeMounts"]}
    volumes.update(device["name"] for device in container.get("volumeDevices", []))
    pod["volumes"] = [volume for volume in pod.get("volumes", []) if volume["name"] in volumes]
    if {volume["name"] for volume in pod["volumes"]} != volumes:
        raise ValueError("The canonical initializer references an absent volume.")
    if not any(volume["name"] == "state" and "persistentVolumeClaim" in volume for volume in pod["volumes"]):
        raise ValueError("Maintenance requires the canonical persistent state claim.")
    pod.pop("initContainers", None)
    pod["containers"] = [container]
    pod["restartPolicy"] = "Never"
    labels["app.kubernetes.io/component"] = "moyai-maintenance"
    for obj in manifests:
        if obj.get("kind") != "Service":
            continue
        selector = obj.get("spec", {}).get("selector")
        if selector and all(labels.get(key) == value for key, value in selector.items()):
            raise ValueError("A rendered Service would route traffic to the maintenance Job.")
    return {
        "apiVersion": "batch/v1",
        "kind": "Job",
        "metadata": {"name": name, "namespace": namespace, "labels": copy.deepcopy(labels)},
        "spec": {"backoffLimit": 0, "activeDeadlineSeconds": deadline_seconds,
                 "completions": 1, "parallelism": 1, "template": template},
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--deployment", required=True)
    parser.add_argument("--namespace", required=True)
    parser.add_argument("--name", required=True)
    parser.add_argument("--operation", choices=OPERATIONS, required=True)
    parser.add_argument("--manifest")
    parser.add_argument("--recipe", choices=("source", "target"))
    parser.add_argument("--deadline-seconds", type=int, default=1800)
    args = parser.parse_args()
    try:
        manifests = [obj for obj in yaml.safe_load_all(sys.stdin) if obj]
        if not all(isinstance(obj, dict) for obj in manifests):
            raise ValueError("Input must contain rendered Kubernetes objects.")
        job = render_job(manifests, **vars(args))
    except yaml.YAMLError:
        print("Invalid rendered YAML; input contents are not echoed.", file=sys.stderr)
        return 2
    except (ValueError, KeyError, TypeError) as error:
        # Only our names-only ValueErrors are operator diagnostics.
        message = str(error) if isinstance(error, ValueError) else "Invalid canonical application manifest."
        print(message, file=sys.stderr)
        return 2
    yaml.safe_dump(job, sys.stdout, sort_keys=False)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

# Kubernetes sandbox computers

Moyai allocates one Kubernetes Job per active computer. The Helm chart selects
`isolated-sandbox` for EKS Auto Mode or `gvisor` for GKE Standard. Existing Modal
and Lambda computers retain their original providers.

## Prerequisites

- For EKS, use 1.36 or later with Auto Mode and a working `isolated-sandbox` RuntimeClass.
  Auto Mode supplies the sandbox runtime on supported versions; there is no
  `computeConfig.sandboxConfig` switch. This provider's qualification targets Auto
  Mode; other EKS compute types require separate qualification.
- For EKS, provide eligible Auto Mode instance capacity, AWS quotas, subnet IPs and a network route
  from trusted application workers to sandbox Pod IPs on TCP 8443. EKS provisions
  capacity independently of Helm. The chart does not promise unlimited capacity.
- Enable network policy enforcement **before** running untrusted code. Merely
  creating a NetworkPolicy does not activate an enforcing network implementation.
  The default policy allows DNS and public HTTP/HTTPS, denies private/link-local
  destinations, and permits transport ingress only from this Moyai release.
- A dedicated sandbox namespace. The installer needs permission to create its
  namespace, RBAC, quota, NetworkPolicy, and a small RuntimeClass-read ClusterRole.
  Application workers receive only Job get/create/delete, Pod get/list, and
  transport Secret get/create in that namespace; guests receive no API token.
- A private S3 bucket configured through the existing `runtimeSecret`. Trusted
  application roles need ListBucket (preflight), GetObject and PutObject for the
  dedicated checkpoint prefix. The store must support conditional puts,
  SSE-S3 and SHA-256 checksum headers. Guests only receive short-lived URLs for
  their individual checkpoint archive, never storage credentials.
- The normal chart prerequisites: model gateway, database, Temporal, private
  application state, authenticated browser/broker endpoints, registry access.
  Fresh Kubernetes-only installs do not require Modal tokens. Keep provider
  credentials needed to resume older Modal or Lambda sessions.

AWS references (checked November 30, 2026):
[cluster setup](https://docs.aws.amazon.com/eks/latest/userguide/agents-cluster-setup.html),
[sandbox limitations](https://docs.aws.amazon.com/eks/latest/userguide/sandboxing-limitations.html),
[resource overhead](https://docs.aws.amazon.com/eks/latest/userguide/sandboxing-features.html).

## GKE Standard with gVisor

Use a GKE Standard cluster with a [gVisor sandbox node pool](https://cloud.google.com/kubernetes-engine/docs/how-to/sandbox-pods),
network policy enforcement, and a route from Moyai workers to guest Pod IPs on
TCP 8443. The cluster needs capacity for the configured workspace CPU, memory,
architecture, and 20 GiB of ephemeral storage per Pod. The checkpoint bucket and
workspace image requirements below also apply on GKE.

Add these values to the installation alongside the digest-pinned `kubernetesSandbox.image`:

```yaml
kubernetesSandbox:
  enabled: true
  runtimeClass: gvisor
```

Run `kubectl get runtimeclass gvisor -o yaml` before installing. If it declares
`overhead.podFixed`, set `cpuMillis` and `memoryMiB` under
`kubernetesSandbox.gvisorPodOverhead` to cover that overhead per Pod (round up).
Omitted overhead counts as zero. This sizes the namespace quota
for the admitted Pods. Kubernetes accounts for the runtime overhead separately
from the workspace container's own requests.

Start a session through Moyai, run a browser task, and write a marker file.
Check the sandbox Pod's `spec.runtimeClassName` is `gvisor` and confirm it runs
on a gVisor node. After the checkpoint is accepted, delete that session's Job
and read the marker on the next turn. Verify DNS and worker-to-guest transport,
as well as denial of metadata and cross-sandbox traffic, on the target cluster.
GKE also documents [gVisor-specific limitations](https://cloud.google.com/kubernetes-engine/docs/concepts/sandbox-pods)
for Linux system calls and container security settings.

## Build and install from this revision

For a versioned release with signed Helm artifacts, prefer the
[verified-chart installation](../charts/moyai/README.md#install). Its signed EKS
preset pins the application and workspace images to the same source revision.
The manual build instructions below are for source qualification or a separately
managed registry; they do not create a publisher-signed release.

Build the application and workspace from the same source revision. The
public `Kubernetes workspace` workflow checks the workspace on pull requests
and `main`, without publishing. The private `BerriAI/moyai-releaser`
**Publish images** workflow publishes tested AMD64 and ARM64 images from
qualified `main` commits to
`ghcr.io/berriai/moyai:kubernetes-workspace-sha-<full-source-sha>`.
Maintainers retrieve the digest and platform-specific digests from the private
run's `kubernetes-workspace-release` artifact. Publication is usable only after
the anonymous pull check passes; the image itself remains publicly pullable.
Pin the digest, never the tag, in Helm. Preserve the published images for recovery.

For a private registry, or before a revision has passed publication, build it
explicitly in a repository your sandbox nodes can pull without guest credentials:

```sh
uv sync --frozen
uv run python -m scripts.kubernetes_image --output .data/kubernetes-image
docker buildx build --platform linux/amd64 \
  --tag "$WORKSPACE_REPOSITORY:$REVISION" --push .data/kubernetes-image
docker buildx imagetools inspect "$WORKSPACE_REPOSITORY:$REVISION"
```

Copy the reported immutable digest into `kubernetesSandbox.image`. For ARM64,
build `linux/arm64` and set `architecture: arm64`. Publish the actual application
Docker image from this revision and set its digest as described in the chart
README. Preserve old workspace images: recovery uses the digest in the accepted
checkpoint, even after the configured image changes.

Add this overlay to the normal installation values:

```yaml
kubernetesSandbox:
  enabled: true
  image: ACCOUNT.dkr.ecr.REGION.amazonaws.com/moyai-workspace@sha256:REPLACE_WITH_REAL_DIGEST
  architecture: amd64
  cpu: 2
  memoryGiB: 8
  maxActive: 10
  idleTimeoutSeconds: 600
  lifetimeSeconds: 3600
  startupTimeoutSeconds: 300
```

```sh
kubectl get runtimeclass isolated-sandbox
helm install moyai ./charts/moyai \
  --namespace moyai --create-namespace \
  -f installation.yaml -f eks-sandboxes.yaml --wait --timeout 15m
```

The default namespace is `<release>-moyai-sandboxes`. Set `namespace` to adopt a
purpose-built namespace and `createNamespace: false` if it already exists. Use a
unique, stable installation ID and checkpoint prefix. Secrets stay in the
existing `runtimeSecret`/`databaseSecret`; do not put keys in Helm values.
The chart rejects mutable workspace tags, shared application/sandbox namespaces,
unsupported sizes and old Kubernetes versions before rendering resources.
An existing populated installation still requires its documented maintenance
upgrade; `helm upgrade` alone is not an application data migration.

## Existing external fleets

Keep `application.mode: externalFleets` and the existing `application.fleetIngress`.
Set `kubernetesSandbox.externalFleet` to the exact `moyai.ai/fleet` label and
`serviceAccount.name` to the fleet's existing application account (with
`serviceAccount.create: false`). Helm provisions sandbox resources and allows
TCP 8443 only from that fleet's API, broker, coordinator and worker Pods in the
application namespace. It does not replace, restart or reconfigure those roles.

The fleet controller must copy the generated sandbox settings into its reviewed
immutable configuration and add this volume to its application Pod templates:

```yaml
volumes:
  - name: kubernetes-api
    projected:
      defaultMode: 0440
      sources:
        - serviceAccountToken:
            path: token
            expirationSeconds: 3600
        - configMap:
            name: kube-root-ca.crt
            items:
              - key: ca.crt
                path: ca.crt
```

Mount it read-only at `/var/run/secrets/moyai-kubernetes` in the application
container. Keep `automountServiceAccountToken: false`; init containers and sandbox
guests do not need this mount. Omit `audience` so Kubernetes selects its API
audience. The application rereads the token file on requests, allowing rotation.
Retain the existing storage/provider credentials and origins. Qualify the exact
image, configuration, service account, namespace, network policy and checkpoint
store before activating a new generation through the fleet's release procedure.
Do not patch a serving generation in place. Preserve its original configuration
and provider credentials for recovery and older sessions.

## Capacity and recovery

`maxActive` caps running/pending Pods through ResourceQuota. Increase it together
with cloud quotas and node capacity. Each computer requests equal CPU/memory limits
and 20 GiB ephemeral storage. The EKS quota includes 256 MiB runtime memory
overhead per Pod. For GKE, see [runtime overhead](#gke-standard-with-gvisor).
The supported Moyai size presets are 2/4/8/16/32/64 CPU and 2/4/8 GiB per CPU.
There is no warm pool in this version. Startup waits at most the configured
startup timeout; capacity exhaustion surfaces as a failed allocation rather than
an unlimited queue. Completed Pods stop consuming the active quota; Jobs and
owned transport Secrets are collected after five minutes.

Authenticated keepalives preserve active work. Idle computers exit after the idle
timeout; every Job also has a hard lifetime. Readiness probes execute inside the
sandbox and do not reset its idle clock. Checkpointing freezes guest command
activity, uploads a filesystem delta, validates its size/checksum, then publishes
a manifest. On the next admitted turn, Moyai restores the accepted checkpoint
into a new Job. Files and installed software persist; live processes and RAM do
not. The same limitations as Lambda filesystem checkpoints apply (including the
4 GiB compressed archive limit). Desktop transport uses the existing remote
command path; no new streaming-video protocol is added.

SELinux labels belong to the replacement sandbox's runtime policy. Checkpoints
omit `security.selinux`, and restore ignores that label in older archives while
retaining the new sandbox's labels. File capabilities, POSIX ACLs, ownership,
modes, and other extended attributes still restore; their failures remain errors.
This behavior requires a workspace image containing the fix. Updating the default
image does not update existing computers or their accepted checkpoints: those
continue to select their pinned image. Do not rewrite checkpoint image digests
as an upgrade shortcut.

Job and Pod UIDs fence every computer. A replacement Pod cannot inherit the old
computer identity or credentials. Launch receipts survive Job garbage collection,
so an ambiguous create or expired allocation is never blindly replayed. A missing
computer without an accepted checkpoint fails visibly rather than becoming an
empty workspace. Backend references determine the provider of existing sessions,
so switching the default does not reinterpret Modal/Lambda identities.

Back up application data and checkpoints together. Do not apply a generic S3 TTL
to `machines/` or `computers/` receipts while the installation can reference them.
Checkpoint garbage collection must retain manifests and archives still referenced
by sessions/backups; this version does not add a retention sweeper. The namespace
and its NetworkPolicy/quota are retained on Helm uninstall deliberately. Stop admission and terminate owned
Jobs before removing access controls or manually deleting the namespace.

Use `kubernetesSandbox.extraEgress` only for specific private service destinations
(for example a private S3 endpoint). Preserve metadata and cross-sandbox blocking.
A private registry may need node-level pull configuration; this version does not
mount image-pull credentials into computers. Do not install untrusted workloads
until you have proved the network-policy and isolation controls on your cluster.

## Local integration verification

The opt-in `KUBERNETES_SANDBOX_LOCAL_DEVELOPMENT=true` escape hatch only accepts an
explicit HTTPS loopback API server. It omits the RuntimeClass and uses short-lived
`kubectl port-forward` connections to the same TLS/authenticated guest service.
It is for a private kind cluster with safe test input, not tenant isolation. The
production Helm chart always forces this setting off.

Run the actual application using `uv run python -m moyai.cli dev`, an isolated data
directory, a real development gateway/model, and a private S3 test bucket. Set the
Kubernetes namespace, pinned image, CPU/memory, architecture, token/CA file paths,
and loopback API URL. The local test account additionally needs `pods/portforward`
create; production RBAC deliberately excludes it. On macOS the host requires an
S3 endpoint reachable by both host and guest. A local TLS store's CA can be added
to a test-only derived workspace image. Record that substitution explicitly.

Through `/api/login`, `/api/sessions`, and `/api/sessions/{id}/messages` (or the UI):

1. Ask the real model to write a unique file and install/use a small package.
2. Wait for the settled answer and accepted checkpoint, with no save warning.
3. Delete only that test session's Job and ask the model to read the existing file
   and import the package without recreating either.
4. Verify a new Job UID, the same file/package values, and a new accepted checkpoint.
5. Restart Moyai on the same isolated data directory and read the file again.

Run the same provider selection on the baseline: it rejects `kubernetes` before
starting, because the provider did not exist. Local kind proves application and
Kubernetes API integration, not Nitro isolation, Auto Mode capacity scaling, EKS
network-policy enforcement, or EKS IAM. Qualify those on an enabled EKS cluster
before production rollout.

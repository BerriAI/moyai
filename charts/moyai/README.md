# Moyai Helm chart

Install a **fresh** split-role Moyai instance at an HTTPS hostname root or under
a path such as https://gateway.example.com/moyai. API, coordinator, broker and
worker use the same immutable application image in one pod. A small proxy routes
requests; the image owns startup, role identity and activation logic.

For Lambda session computers, see
[protected guest workers](docs/lambda-guest.md) and the
[example values overlay](examples/lambda-guest.yaml).

The default `singlePod` deployment keeps one writable installation receipt. For
replicas on separate nodes and zones, see [high availability](docs/high-availability.md).
HA installations can also [scale workers independently](docs/high-availability.md#scale-workers-independently) using a fixed pool or KEDA.
Bundled PostgreSQL/Temporal are persistent development dependencies. Use external
services when availability requirements exceed this layout, or replicate bundled
Temporal on remote PostgreSQL with `temporal.replicas`. No Terraform, cloud
resources, DNS or Cloudflare policies are created.

## Prerequisites and secrets

- Kubernetes 1.29+, Helm 3.19+ and an existing namespace.
- A private S3-compatible bucket and workload credentials or storage keys.
- A reachable LiteLLM Responses-capable model and credentials for the selected sandbox provider (Modal by default).
- PostgreSQL and Temporal, or the bundled dev dependencies below.
- An ingress/tunnel preserving Host, streaming and WebSockets, with a public
  broker URL that reaches this pod before activation.
- A suitable persistent-volume StorageClass. Use a retained/encrypted class on
  EKS. The chart creates namespaced PVCs, not a cluster-wide StorageClass.

Create secrets through your secret manager/ExternalSecrets **before** installing.
Keep credentials out of Helm values and Git. The Secret named by runtimeSecret
contains OBJECT_STORAGE_BUCKET, OBJECT_STORAGE_REGION, LITELLM_API_BASE,
LITELLM_API_KEY and AGENT_MODEL. Modal deployments also require MODAL_TOKEN_ID,
MODAL_TOKEN_SECRET and MODAL_APP_NAME; the Kubernetes backend does not use them.
Optional keys include storage credentials, TEMPORAL_API_KEY, WORKSPACE_PASSWORD
and Cloudflare settings from [the Docker installer](../../deploy/docker/README.md).
Missing signing/encryption keys are generated once into the private state PVC.

The Secret named by databaseSecret must contain MOYAI_DATABASE_URL. With bundled
PostgreSQL, also supply POSTGRES_PASSWORD, MOYAI_DB_PASSWORD and TEMPORAL_PASSWORD.
The application URL must use user/database moyai, the same MOYAI_DB_PASSWORD
(URL-encoded), and host <release>-moyai-postgres. For release product-dev, use
product-dev-moyai-postgres. Each installation ID must be unique for shared
databases, buckets and queues.

## Kubernetes sandbox backend

Enable `kubernetesSandbox.enabled` to run computers as isolated Kubernetes Jobs.
On EKS 1.36+ Auto Mode the chart selects `isolated-sandbox`. On a GKE Standard
cluster with a gVisor sandbox node pool, set `kubernetesSandbox.runtimeClass: gvisor`.
Both use enforced network policy and a digest-pinned workspace image. See the
[GKE setup and verification steps](../../docs/kubernetes-sandboxes.md#gke-standard-with-gvisor) and the
[build, install and recovery guide](../../docs/kubernetes-sandboxes.md) for the
values overlay, capacity controls, and local/EKS qualification steps.

## Install

After a Moyai release publishes this chart, verify its OCI signature and both
image signatures using the exact publisher identity, issuer, source SHA and
release tag documented in that release. Install the verified local archive.
Keep the expected identity anchored in your trusted release policy; do not
accept any identity presented by a downloaded receipt.

For example, the signed `0.3.0` release installs EKS session computers with:

    helm install product-dev ./verified/moyai-0.3.0.tgz \
      --namespace moyai-product-dev -f product-dev.yaml \
      -f ./verified/eks-values.yaml

The preset is `moyai/files/eks-values.yaml` inside the signed chart. It enables
Kubernetes computers and pins the application and workspace images by digest;
apply it last. A standalone values attachment or checksum alone does not
establish its authenticity. Keep installation-specific destinations and Secret
references in `product-dev.yaml`. The [Lambda overlay](docs/lambda-guest.md)
and [high availability](docs/high-availability.md) need `0.3.0` or later;
the `0.2.1` archive predates both.

A release chart pins the image digest built from the same revision. For a source
checkout, build/push its Docker image and explicitly set image.digest. An older
image lacks the chart runtime and path support. The fake digests in ci/*.yaml are
only for rendering, never deployment.

Example product-dev.yaml:

    installationId: moyaidev
    publicUrl: https://gateway.example.com/moyai
    runtimeSecret: moyai-runtime
    databaseSecret: moyai-database
    persistence:
      storageClass: retained-encrypted-ebs
    postgresql:
      enabled: true
      persistence:
        storageClass: retained-encrypted-ebs
    temporal:
      bundled: true
      namespace: moyai-product-dev
    config:
      OBJECT_STORAGE_PREFIX: product-dev/product
      MOYAI_NATIVE_OBJECT_PREFIX: product-dev/native
    serviceAccount:
      name: moyai

For external services, leave bundled flags false and set temporal.address,
temporal.namespace and temporal.tls. Set the database URL in the existing Secret.
Use persistence.existingClaim to adopt an existing state claim; an existing service
account needs serviceAccount.create=false and serviceAccount.name.

To keep the bundled Temporal server but use remote PostgreSQL for its history and
visibility stores, set `temporal.persistence` as in
[examples/remote-temporal.yaml](examples/remote-temporal.yaml). App PostgreSQL is
independent. Follow the [staged install and maintenance runbook](docs/remote-temporal.md):
the operator provisions SQL schemas and a dedicated Temporal namespace first.
Remote SQL requires certificate/hostname verification and existing Secret
references; the server gets runtime grants only. Leaving `persistence: null`
preserves the existing bundled PostgreSQL initialization path.

**Design deviation for the pinned Temporal 1.32.1 driver:** remote database names
containing `%`, `?`, `#`, ASCII controls or DEL fail early. Other valid punctuation,
spaces and Unicode remain supported; database names and schema identities stay
unchanged. Secret-backed `PGPASSWORD` preserves password whitespace without the
driver's URI/connection-attribute transformations. See the
[compatibility adjustment](docs/remote-temporal.md#pinned-driver-compatibility-adjustment)
for the evidence and exact restrictions.

## Labels and placement

`commonLabels` and `application.labels`, `temporal.labels`, `postgresql.labels`
apply to Deployment and Pod metadata of chart-owned workloads. Component labels
override common labels. Selectors remain fixed; `app`,
`app.kubernetes.io/instance`, `app.kubernetes.io/component`, `pod-template-hash`
and `moyai.ai/*` are reserved workload labels. Kubernetes string key/value rules
apply, including valid empty values. Quote values such as `"true"` and `"123"`.
Other recommended labels, such as `app.kubernetes.io/part-of`, remain available.

The existing root `nodeSelector`, `tolerations` and `affinity` still control only
the application Pod. Temporal and PostgreSQL have their own corresponding
settings; neither inherits application placement. See
[examples/workload-placement.yaml](examples/workload-placement.yaml).
Node selectors may use keys such as `moyai.ai/pool`: workload-label reservations
do not restrict node labels. These settings do not propagate to external fleets,
fleet ingress, or dynamically created sandbox Jobs.

Empty defaults preserve existing placement. Label/placement changes roll the
affected singleton Deployment and can cause downtime. Check node capacity,
taints, volume attachment and PVC node affinity before a change; the chart does
not override storage topology or increase replicas to repair a Pending Pod.

## Generic configuration and Secrets

The packaged application generates `files/config-policy.json` from its consumed
settings and SDK inputs. Helm rejects credential names and aliases from `config`
before rendering, including lowercase names. For example, move
`config.LITELLM_API_KEY`/`config.GATEWAY_KEY` to the existing `runtimeSecret`,
then remove those entries from values. Database URLs belong in `databaseSecret`.
Use your existing Secret manager to perform that migration. Removing values
does not erase old Helm release history: rotate previously exposed credentials.

Ordinary aliases retain their application precedence. Boolean/numeric public
config, AWS profiles/role references and Modal credential-file paths are allowed.
Conflicting case variants and aliases that contradict chart-owned topology fail
with key-only diagnostics. Exact generated keys retain their existing overwrite
behavior. Secret-to-ConfigMap `envFrom` precedence and the explicit
`MOYAI_DATABASE_URL` Secret binding are unchanged.

## Ingress and Cloudflare

The Service <release>-moyai:8080 is ClusterIP. Add its route to the existing gateway
Ingress, or enable ingress.enabled and configure ingress.className, annotations
and TLS. The optional Ingress derives host and Prefix path from publicUrl.
ALB grouping depends on the installed controller: creating another Ingress does
not promise reuse of the existing ALB. For EKS Auto Mode, configure sharing through
your IngressClass/IngressClassParams or the existing gateway Ingress.

Forward /moyai and descendants **without rewriting**. The proxy selects roles
using the external path; the app normalizes it before authentication and routing.
/moyai redirects to /moyai/. The chart proxy rejects sibling routes. Root-host
deployments use the same image and chart. Probes use internal /health. Disable
buffering and allow long-lived streams/WebSockets in additional ingress layers.

During single-pod activation the public /moyai/broker/health must reach the
broker. The singleton Service publishes not-ready endpoints to allow this check.
The proxy returns 503 for browser/webhook routes until role identities match,
the public broker check succeeds and the persisted resume receipt is confirmed.
The proxy mounts only a nonsecret activation marker, never private state.

For Cloudflare Access, protect prefixed browser and broker routes with their
appropriate audiences and supply broker service credentials for activation.
Webhook exceptions remain exact, signed application routes, with the prefix
added in the external policy. /cdn-cgi/access/logout stays at the hostname root.
Register enabled OAuth callbacks with the prefix, for example
https://gateway.example.com/moyai/auth/google/callback.
A path is not a browser security boundary: sibling apps share an origin. Use
separate hostnames for applications that must not share that trust boundary.

## Restart, recovery and upgrades

Setup validates dependencies, creates empty installation schemas, starts the four
owners and activates the installation. Readiness verifies HTTP and release
identity; it does not prove model execution. Sign in, run a real file task, restart
the pod and verify the session/file remain available.

Fresh installation and restarts use the **same image**. Application image changes
require maintenance; an ordinary Helm image update fails closed against persisted
state. For H1-capable source/target revisions on the same backend, use the
[singleton maintenance procedure](docs/remote-temporal.md#same-backend-application-upgrade).
It uses the existing begin-upgrade, stopped-owner apply-upgrade and resume
commands. The chart's transient Job shares image/config/placement helpers with
the application Pod, and cannot receive application Service traffic.
`application.suspended: true` renders zero app replicas for fresh staging or
already-drained maintenance. It does not stop old owners by itself or suspend
external fleets. There is no automatic image-upgrade controller.
Do not use Helm rollback to reverse schema migrations or delete state to make
an upgrade start. Automatic Argo image updates are inappropriate. Public URL/path
and data-destination changes also require explicit migration.

PVCs carry Helm keep and Argo prune/delete protection. Choose a Retain StorageClass
and back up installation state, PostgreSQL and objects together. Helm uninstall
retains claims, but does not make backups. Adopt retained claims deliberately
through existingClaim; never replace state belonging to populated schemas.

## Publication and validation

The release publisher packages this chart from one qualified application commit,
pins both application and workspace images, and publishes the versioned archive
to `oci://ghcr.io/berriai/charts/moyai`. A GitHub version release and Helm chart
work together: the release records the source and artifacts; Helm installs the
Kubernetes resources. Chart version `X.Y.Z` matches release tag `vX.Y.Z`, while
the packaged `appVersion` records the full source SHA. Bump `Chart.yaml` for every
publication. Existing versions are immutable. A source chart version alone
does not establish that a signed archive has been published.

The signed release contract covers the chart OCI digest and both image digests
using keyless Cosign. This is distinct from Helm's PGP `.prov` / `helm --verify`
mechanism. Use exact publisher identity and OIDC issuer checks, and verify the
source/release annotations. Pin the verified digest and install those same
archive bytes; do not verify one tag resolution then install a newly resolved
tag. Never disable signature or transparency checks to use an older unsigned
release.

Public CI validates charts and images without publishing. Publication does not
deploy or migrate any existing installation. Registry access and signature
preservation must be arranged separately for private mirrors. Runtime in AWS
does not by itself imply an ECR-only distribution path or an AWS-only model
provider; validate those installation requirements separately.

The release archive includes `templates/maintenance.yaml` and the application
helpers it shares. Render the offline Job directly with Helm using
`--show-only templates/maintenance.yaml`, inspect it, then use `kubectl create`.
Rendering needs only Helm; there is no separate Python renderer or dependency
installation. The Job is disabled by default and is never a Helm hook.
Pass `maintenance.enabled=true` only to the standalone render command; do not
save it in release values or use it with `helm install` or `helm upgrade`.
The [maintenance runbook](docs/remote-temporal.md#same-backend-application-upgrade)
contains the required drain, rendering and execution commands.

    helm lint charts/moyai -f charts/moyai/ci/bundled.yaml
    helm lint charts/moyai -f charts/moyai/ci/external.yaml
    uv run pytest charts/tests/test_chart.py --confcutdir=charts -q

The full focused suite is `python -m pytest -o addopts= charts/tests -q
--confcutdir=charts`. The optional `MOYAI_TEST_TEMPORAL_CONFIG=1` test additionally
requires the pinned Temporal image already present in Docker and exercises its
native template loader with networking disabled. That parser check is not SQL
authentication or actual Moyai E2E. Release qualification also requires real SQL
TLS/auth, actual cluster placement/network tests, and baseline/final local app
workflow evidence tied to the packaged chart/image.

The CPU-only template and driver tests use the pinned server's Go template/driver
dependencies: run `go test ./...` from `charts/tests/temporal_uri` with Go 1.26.8.
Helm CI runs this suite with the version from `go.mod`, alongside Python chart and
packaged-chart tests. These exercise template output and lib/pq's public parser;
they do not copy or execute Temporal's private URI builder. SQL authentication
and plugin compatibility require the pinned-server integration checks.
See the [pinned-driver compatibility adjustment](docs/remote-temporal.md#pinned-driver-compatibility-adjustment)
before treating successful rendering or credential transport as full H1 qualification.

## Private UI with a separate broker endpoint

Set `publicUrl` to the private browser URL and `brokerUrl` to the HTTPS machine
URL, using the same base path (both root URLs are supported). The app uses
`MOYAI_BROKER_URL` for native worker inference and activation's broker identity
check. Cookies, OAuth redirects and browser origin checks still use
`MOYAI_PUBLIC_URL`. Omitting `brokerUrl` retains existing routing.

When configured, `<release>-moyai-broker:8080` is a **ClusterIP** Service targeting
a dedicated proxy listener. Only `<basePath>/broker/*` reaches the broker role;
UI, login, hooks and all other paths return 404. Single-pod activation publishes
unready endpoints for route verification. HA Services select ready replicas. Point an
existing authenticated Cloudflare tunnel at this Service; no extra Ingress or
AWS load balancer is created. The chart does not create DNS or Access policies.

Protect the entire broker hostname with a separate Cloudflare Access application
and a Service Auth policy allowing only a dedicated service token. Enable Access
JWT validation in the tunnel. Supply the team domain, distinct UI/broker audiences,
and service token pair through `runtimeSecret`, never Helm values. The application
still verifies the broker JWT audience and signed, single-request inference
permission. Access credentials do not grant access to UI paths or authorize model
requests on their own. Do not add browser Allow or Bypass policies to the broker.

A coding CLI chat calls the broker from its session computer, which has no service
token. Set `MOYAI_GUEST_BROKER_URL` to the address computers reach the broker by; a
CLI chat does not run without it. See `docs/coding-clis.md`.

Changing only the broker transport preserves the persisted installation identity
and keys. It still requires the normal deployment restart/activation check. Use
an image built from the same revision as this chart; older images ignore the new
setting. Docker installs can also set `MOYAI_BROKER_URL` in `.env` and route only
broker paths through their externally managed authenticated proxy.

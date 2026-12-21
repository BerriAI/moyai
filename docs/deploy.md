# Deploy Moyai

Moyai runs on Kubernetes next to Temporal and OpenSandbox, and stores its data in PostgreSQL.

```mermaid
flowchart LR
  users([Users]) --> ingress[Ingress]
  subgraph cluster[Kubernetes cluster]
    ingress --> moyai[Moyai]
    moyai --> temporal[Temporal]
    moyai --> opensandbox[OpenSandbox]
    opensandbox --> sandboxes[Sandbox Pods]
    moyai <--> sandboxes
  end
  moyai --> postgres[(PostgreSQL)]
  temporal --> postgres
  moyai --> litellm[LiteLLM gateway]
```

## Install with the script

[`scripts/install.sh`](../scripts/install.sh) creates the Secrets, then installs Temporal, OpenSandbox, and Moyai with Helm. It asks before changing the cluster and is safe to run again to upgrade or change settings. It needs `kubectl`, `helm`, `curl`, and `openssl`.

To try Moyai with an in-cluster PostgreSQL and no ingress:

```bash
curl -fsSL https://raw.githubusercontent.com/BerriAI/moyai/main/scripts/install.sh | bash -s -- --with-postgres
```

Open Moyai with the port-forward the script prints and create the admin account. The bundled PostgreSQL is one pod with one volume and no backups, so use it for evaluation only.

For anything beyond a trial, run the script from a release tag rather than from `main`, and pass the Moyai chart version it printed so a rerun installs the same release. Replace `<tag>` with a tag from the [releases page](https://github.com/BerriAI/moyai/releases):

```bash
git clone --depth 1 --branch <tag> https://github.com/BerriAI/moyai.git
bash moyai/scripts/install.sh --version <chart-version> --with-postgres
```

Without `--version`, the script looks up the latest Moyai chart once, prints it in the plan, and installs that exact version.

Each part can be placed or skipped on its own:

| To | Pass |
| --- | --- |
| Choose namespaces | `--namespace`, `--temporal-namespace`, `--opensandbox-namespace`, `--sandbox-namespace` |
| Pin versions | `--version`, `--temporal-chart-version` |
| Use mirrored charts or images | See [Private registry or air-gapped install](#private-registry-or-air-gapped-install) |
| Limit OpenSandbox's secrets and `pods/exec` access to the sandbox namespace | `--opensandbox-scoped-rbac` |
| Use a Temporal you already run | `--temporal-address HOST:PORT` |
| Use an OpenSandbox you already run | `--opensandbox-domain HOST:PORT` with `OPENSANDBOX_API_KEY` set |
| Install only some parts | `--components temporal,moyai` or `--skip opensandbox` |
| Set replicas | `--replicas 2`, or `--min-replicas` and `--max-replicas` for autoscaling |
| Add your own chart values | `--values FILE` or `--set KEY=VALUE` for Moyai; `--temporal-values FILE`; `--opensandbox-values FILE` |
| Preview without changing anything | `--dry-run` |
| Remove the Helm releases | `--uninstall` |

OpenSandbox installs cluster-wide CRDs, so a cluster holds one install; the script stops if it finds another and asks for `--opensandbox-domain` instead. Run `bash install.sh --help` for every option.

The script installs OpenSandbox 1.3.1 from the chart vendored in [`charts/vendor/opensandbox`](../charts/vendor/opensandbox/UPSTREAM.md), pinned to upstream commit `0ffc3cf1b75b88027dd208582366944e7bb0dd2d`. Run on its own, without a checkout, it downloads that commit and checks the archive's sha256 before using it. Every OpenSandbox image is pinned by digest.

By default the OpenSandbox server can manage Secrets, and the controller can exec into Pods, in every namespace. `--opensandbox-scoped-rbac` moves just those two permissions into Roles in the sandbox namespace, with a Helm post-renderer. It needs a checkout of this repository, `node`, and Helm 3. Other permissions stay cluster-wide because the OpenSandbox informers watch the whole cluster.

### Private registry or air-gapped install

The script pulls these images and charts. Mirror them, then point the script at the mirror:

| What | Default | Override |
| --- | --- | --- |
| OpenSandbox chart | `charts/vendor/opensandbox` in this repository | `--opensandbox-chart DIR`, `.tgz`, or `oci://...` (`OPENSANDBOX_CHART`) |
| OpenSandbox images: `opensandbox/server`, `controller`, `execd`, `egress`, `image-committer`, tag `release-1.3.1` | `sandbox-registry.cn-zhangjiakou.cr.aliyuncs.com` | `--opensandbox-image-registry HOST[/PATH]` (`OPENSANDBOX_IMAGE_REGISTRY`) |
| Temporal chart | `temporal` from `https://temporalio.github.io/helm-charts` | `--temporal-chart PATH` or `oci://...` (`TEMPORAL_CHART`) |
| Moyai chart | `oci://ghcr.io/berriai/charts/moyai` | `--chart` (`MOYAI_CHART`) |
| Moyai and runner images | `ghcr.io` | `--set global.imageRegistry=...`, see below |
| PostgreSQL (`--with-postgres` only) | `postgres:17` | `--postgres-image` |

With `--opensandbox-image-registry mirror.example.com/proxy`, the server image becomes `mirror.example.com/proxy/opensandbox/server:release-1.3.1@sha256:...`. The digests stay pinned, so copy each image's full multi-architecture index unchanged, for example with `crane copy` or `skopeo copy --all`. The same images, with the same digests, are on Docker Hub as `docker.io/opensandbox/*`; pass `--opensandbox-image-registry docker.io` to pull them from there. Temporal's own images come from its chart; set them with `--temporal-values`.

If you set `configToml` in an `--opensandbox-values` file, it replaces the script's copy: set `[runtime].execd_image`, `[egress].image`, and `[kubernetes].namespace` in it yourself.

## Connect your apps

Once Moyai is running, connect each app from **Settings**:

- [Connect Okta](connect-okta.md) for single sign-on
- [Connect LiteLLM](connect-litellm.md) for models and MCP tools
- [Connect GitHub](connect-github.md)
- [Connect Slack](connect-slack.md)
- [Add users and teams](users-and-teams.md)

GitHub and Slack call Moyai back on its public URL. Before connecting them on a port-forward install, run the script again with `--public-url` and route that hostname to Moyai.

## Deploy for production

**Before you start:** Have a Kubernetes cluster with Helm, kubectl, and sandbox node capacity; a DNS name and HTTPS ingress; external PostgreSQL; and a LiteLLM gateway. Start with one team, test a real coding session and a backup restore, then add more teams.

Moyai needs its own PostgreSQL database and a user that can create tables. Temporal needs two more databases on the same server, `temporal` and `temporal_visibility`, owned by the Temporal database user.

### With the script

Pass your PostgreSQL details and public URL. Secrets come from the environment, not from flags:

```bash
curl -fsSLO https://raw.githubusercontent.com/BerriAI/moyai/main/scripts/install.sh
DATABASE_URL='postgres://moyai:<password>@postgres.example.com:5432/moyai' \
TEMPORAL_DB_PASSWORD='<password>' \
bash install.sh \
  --public-url https://moyai.example.com \
  --temporal-db-addr postgres.example.com:5432 --temporal-db-user temporal \
  --gateway-url https://gateway.example.com --default-model my-model
```

Then set up HTTPS with your ingress or load balancer to route your public hostname to the `moyai` Service on port `8787`. Stream SSE without buffering and allow WebSocket upgrades if you use computer sessions. Restrict visitor access until you create the first admin. See [Size a production deployment](#size-a-production-deployment) before adding teams.

The script runs the Helm steps below. Follow them by hand instead if you manage releases yourself: install Temporal and OpenSandbox as separate Helm releases, then Moyai.

### Install Temporal

On your PostgreSQL server, create two more databases named `temporal` and `temporal_visibility`, both owned by the Temporal database user. Replace the PostgreSQL address and username below. The chart initializes the schemas and registers a Temporal namespace named `moyai`.

```bash
TEMPORAL_DB_ADDR=postgres.example.com:5432
TEMPORAL_DB_USER=temporal
kubectl create namespace temporal
read -rsp 'Temporal database password: ' TEMPORAL_DB_PASSWORD; printf '\n'
printf '%s' "$TEMPORAL_DB_PASSWORD" | kubectl -n temporal create secret generic temporal-db --from-file=password=/dev/stdin
unset TEMPORAL_DB_PASSWORD

helm upgrade --install temporal temporal --repo https://temporalio.github.io/helm-charts \
  --version 1.9.0 -n temporal --wait --timeout 10m -f - <<EOF
server:
  config:
    persistence:
      numHistoryShards: 512
      datastores:
        default:
          sql: &postgres
            pluginName: postgres12
            driverName: postgres12
            databaseName: temporal
            connectAddr: "$TEMPORAL_DB_ADDR"
            connectProtocol: tcp
            user: "$TEMPORAL_DB_USER"
            existingSecret: temporal-db
            manageSchema: true
        visibility:
          sql:
            <<: *postgres
            databaseName: temporal_visibility
    namespaces:
      create: true
      namespace:
        - name: moyai
          retention: 3d
EOF
```

Moyai connects to `temporal-frontend.temporal.svc.cluster.local:7233` in the Temporal namespace `moyai`. Keep the frontend on a trusted network; Moyai connects over plain gRPC. If your PostgreSQL requires TLS, configure it in [both Temporal datastores](https://github.com/temporalio/helm-charts/blob/temporal-1.9.0/charts/temporal/values.yaml).

### Install OpenSandbox

Run these commands from a checkout of this repository. They install the [OpenSandbox 1.3.1 chart](https://github.com/opensandbox-group/OpenSandbox/blob/0ffc3cf1b75b88027dd208582366944e7bb0dd2d/manifests/HELM-DEPLOYMENT.md) vendored in `charts/vendor/opensandbox`, with its images pinned by digest, and put the same generated API key in both Kubernetes namespaces that need it. To use a mirror, also set `image.repository` for the controller and the server, and change the host in the other three image references.

```bash
cp -R charts/vendor/opensandbox ../opensandbox-charts
helm dependency build ../opensandbox-charts/opensandbox

kubectl create namespace opensandbox-system
kubectl create namespace opensandbox
kubectl create namespace moyai
OPENSANDBOX_API_KEY=$(openssl rand -hex 32)
printf '%s' "$OPENSANDBOX_API_KEY" | kubectl -n opensandbox-system create secret generic opensandbox-api-key --from-file=OPENSANDBOX_API_KEY=/dev/stdin
printf '%s' "$OPENSANDBOX_API_KEY" | kubectl -n moyai create secret generic moyai-opensandbox --from-file=OPENSANDBOX_API_KEY=/dev/stdin
unset OPENSANDBOX_API_KEY

helm upgrade --install opensandbox ../opensandbox-charts/opensandbox \
  -n opensandbox-system --wait --timeout 10m -f - <<'EOF'
base:
  fastSandbox:
    namespaces:
      createSystem: false
opensandbox-controller:
  controller:
    image:
      tag: release-1.3.1@sha256:fd5d485a4c3e409f72971812f4c3634a8b266acc4c26ce6537baa39bc3cc9b18
    snapshot:
      imageCommitterImage: sandbox-registry.cn-zhangjiakou.cr.aliyuncs.com/opensandbox/image-committer:release-1.3.1@sha256:35df1271820ecc4afced80165107e2f19c583e2420c2db2c5e4ece0fb790e649
opensandbox-server:
  server:
    image:
      tag: release-1.3.1@sha256:2e529fbadc4ac4758303a08020bb4661b98f2d594b758fa895d30d7b2aaa2985
    env:
      - name: OPENSANDBOX_SERVER_API_KEY
        valueFrom:
          secretKeyRef:
            name: opensandbox-api-key
            key: OPENSANDBOX_API_KEY
  # The chart's default server config, with the two images pinned by digest.
  configToml: |
    [server]
    host = "0.0.0.0"
    port = 80
    api_key = ""

    [log]
    level = "INFO"

    [runtime]
    type = "kubernetes"
    execd_image = "sandbox-registry.cn-zhangjiakou.cr.aliyuncs.com/opensandbox/execd:release-1.3.1@sha256:773e18fdef801f446f084bda3ed38271731e79549abf27e505a3e8cc8915cda8"

    [kubernetes]
    kubeconfig_path = ""
    namespace = "opensandbox"
    informer_resync_seconds = 300
    informer_watch_timeout_seconds = 60
    workload_provider = "batchsandbox"
    batchsandbox_template_file = "/etc/opensandbox/example.batchsandbox-template.yaml"

    [egress]
    image = "sandbox-registry.cn-zhangjiakou.cr.aliyuncs.com/opensandbox/egress:release-1.3.1@sha256:848590c0e39639f6054337834b200bbc610e3cb3a0769bad5faf978b2956c9dd"
    mode = "dns+nft"
EOF
```

Moyai uses `opensandbox-server.opensandbox-system.svc.cluster.local:80` over HTTP. Use the default Kubernetes runtime and keep the OpenSandbox service internal. Moyai must be able to reach runner Pods in `opensandbox` on TCP port `8788`; runners must be able to reach Moyai's Service. The Moyai and sandbox Pods both need access to `ghcr.io` to pull the published image.

If you restrict sandbox egress, allow DNS, Moyai's server for callbacks and relays, your checkpoint bucket if you use S3, GitHub (`github.com` and `api.github.com`) if used, and any package registries required by your workflows. Test a clone, a model turn, and checkpoint restore under that policy.

#### Pull runner images from a private registry

Set `global.imageRegistry` in the **Moyai** values to use a shared mirror for chart images, including the runner. For a custom runner, set `opensandbox.sandboxImage` to a path relative to that mirror or a full image reference that names its own registry. Create the registry Secret in the sandbox workload namespace (`opensandbox` by default), even if a Secret with the same name already exists in the Moyai release namespace.

For the default OpenSandbox 1.3.1 Helm installation (BatchSandbox), add the same secret names to its workload template. For example, add this to your **OpenSandbox** values:

```yaml
opensandbox-server:
  extraFiles:
    example.batchsandbox-template.yaml: |
      spec:
        replicas: 1
        template:
          spec:
            restartPolicy: Never
            imagePullSecrets:
              - name: regcred
```

If you already use a custom template, add `spec.template.spec.imagePullSecrets` to the file configured by `[kubernetes].batchsandbox_template_file`. On dedicated sandbox nodes, add a toleration for the regular sandbox taint if needed. When using `sandboxImagePrepull.startupTaintKey`, remove any catch-all toleration from the runner template and do not tolerate the startup taint, or runner pods can schedule before the pre-pull finishes. Apply the OpenSandbox Helm upgrade before creating new runners. The template applies to new BatchSandbox pods, not pods that already exist.

### Install Moyai

Install the Moyai chart from the OCI registry, pinned with `--version`. Leave the image settings alone so the server and sandbox runners use the image selected by the chart.

1. Create these Kubernetes Secrets in the `moyai` namespace:

   | Secret | Key | Value |
   | --- | --- | --- |
   | `moyai-db` | `DATABASE_URL` | PostgreSQL connection URL |
   | `moyai-session` | `MOYAI_SESSION_SECRET` | Persistent random value of at least 32 characters, for example from `openssl rand -hex 32` |

2. Save this as `moyai-values.yaml` and replace the example public URL, gateway URL, and model. This example uses shared PostgreSQL checkpoints and starts with two server replicas. Provide at least two eligible server nodes and the Kubernetes resource metrics API (typically Metrics Server) for autoscaling.

   ```yaml
   publicUrl: https://moyai.example.com
   autoscaling:
     enabled: true
     minReplicas: 2
     maxReplicas: 5
   database:
     existingSecret: moyai-db
     poolMax: 10
   storage:
     backend: postgres
   opensandbox:
     domain: opensandbox-server.opensandbox-system.svc.cluster.local:80
     protocol: http
     apiKeyExistingSecret: moyai-opensandbox
     warmPoolMin: 2
     warmPoolMax: 10
   sandboxImagePrepull:
     enabled: true
   temporal:
     address: temporal-frontend.temporal.svc.cluster.local:7233
     namespace: moyai
   auth:
     mode: accounts
     sessionSecretExistingSecret: moyai-session
   gateway:
     apiBase: https://gateway.example.com
     defaultModel: my-model
   ```

3. Install the chart. Set up HTTPS using your ingress or load balancer to route your public hostname to the `moyai` Service on port `8787` in the `moyai` namespace. Stream SSE without buffering and allow WebSocket upgrades if you use computer sessions. Restrict visitor access until you create the first admin.

   ```bash
   helm show chart oci://ghcr.io/berriai/charts/moyai | grep '^version:'
   helm upgrade --install moyai oci://ghcr.io/berriai/charts/moyai --version <version> \
     -n moyai -f moyai-values.yaml
   kubectl -n moyai rollout status deployment/moyai
   ```

4. Open your Moyai URL. On **Set up Moyai**, enter your name, email, and a password of at least 12 characters, then choose **Create admin account**. The setup screen closes once the first admin exists.

### Size a production deployment

Size for peak concurrent sessions, not account count. If 500 developers need up to 200 sessions at once, plan for at least 200 live sandboxes. Ramp real sessions and viewers through your ingress before expanding. Watch HTTP 429s, turn queue time, sandbox startup, and CPU, memory, and database usage.

**Moyai replicas.** Start with the two to five replicas in the example. The HPA scales on CPU and memory utilization relative to the pod's resource requests. Tune `resources.requests` and `autoscaling.maxReplicas` from your pilot. For a fixed replica count, set `autoscaling.enabled: false` and `replicaCount: 2`. Replicas share the same Temporal task queue and PostgreSQL database. Moyai uses PostgreSQL notifications and shares event reads among viewers of the same session on each replica.

**Checkpoints and upgrades.** Use `storage.backend: postgres` as above, or set `storage.backend: s3`, `storage.s3Bucket`, and `storage.s3Region` with credentials available to the Moyai server. For an S3-compatible service, set `storage.s3Endpoint` and make the endpoint reachable from the runners. With S3, files attached in web chat are kept in the same bucket under `uploads/`: the server's credentials need to put, get and delete objects there. Both shared backends support rolling updates. The chart keeps the old pod serving until its replacement is ready. If you tune rollout timing, `rollout.terminationGracePeriodSeconds` must cover `rollout.preStopSeconds`, `rollout.drainSeconds`, and 10 seconds for cleanup. Keep server and runner images on the same release. Do not use `storage.backend: local` with multiple replicas. Before changing backends, copy and verify existing checkpoint archives under the same keys; Moyai does not move them automatically.

**PostgreSQL and Temporal.** Budget up to `database.poolMax` main connections per Moyai replica (default 10, minimum 2) plus up to five more per replica if you store checkpoints in PostgreSQL. Leave room for Temporal, migrations, and operations. With OpenTelemetry enabled, watch `moyai.postgres.pool.waiting` before raising the pool limit; `moyai.postgres.pool.connections` shows idle and in-use connections per pool. Use PostgreSQL with failover and point-in-time recovery, and test restores of the Moyai and both Temporal databases plus any checkpoint bucket. For Temporal availability, start with `server.frontend.replicaCount`, `server.history.replicaCount`, and `server.matching.replicaCount` set to 2 and spread their pods across nodes.

**Sandboxes.** Each default portable sandbox requests 500m CPU and 4 GiB of memory. Two hundred need **100 CPU cores and 800 GiB** before warm sandboxes and system overhead. Enable node autoscaling, check cluster and namespace quotas, and tune requests and limits for new sandboxes under `opensandbox.blueprintResources.portable-default.cpu` and `opensandbox.blueprintResources.portable-default.memory`.

By default, the portable blueprint keeps a session's sandbox for 900 idle seconds so the next turn can reuse it. To change this per blueprint, set `opensandbox.blueprintIdleTimeouts` to a map of blueprint IDs to non-negative integer seconds (or set `MOYAI_BLUEPRINT_IDLE_TIMEOUTS` to the same map as JSON outside Helm). For example, set `opensandbox.blueprintIdleTimeouts.portable-default=0` to checkpoint and release the sandbox as soon as the session becomes idle after a turn. The session remains available and its next turn restores the checkpoint in a new sandbox. This setting does not change how long unclaimed warm sandboxes stay in the pool.

To checkpoint and release only task sandboxes after each turn, set `opensandbox.releaseTaskSandboxesAfterTurn=true` in Helm. It is off by default. When enabled, bot tasks (including delegated bot children) and automation tasks release their sandbox as soon as the session becomes idle, overriding their blueprint idle timeout. A later turn restores the checkpoint. Regular sessions, bot chats, and the warm pool keep their existing idle behavior. This setting is not available through admin settings or the API.

The shared warm pool targets 2–10 idle sandboxes by default. Tune `opensandbox.warmPoolMin` and `opensandbox.warmPoolMax` to any non-negative integers (`warmPoolMin <= warmPoolMax`), or set both to 0 to disable prewarming. The example enables the runner image pre-pull DaemonSet. If you use a dedicated sandbox node pool, set `sandboxImagePrepull.nodeSelector` and, if needed, `sandboxImagePrepull.tolerations` to match it. Pre-pull helps on nodes it can reach before work arrives; keep warm sandboxes ready for bursts.

**OpenSandbox runner identity.** Upgraded runners reject a mismatched sandbox ID but accept requests without an ID by default so that older server replicas can finish their work. Enable `opensandbox.requireRunnerSandboxId` (or `MOYAI_OPENSANDBOX_REQUIRE_RUNNER_SANDBOX_ID=true` outside Helm) only after all server replicas and your rollback target send sandbox IDs and the runner image supports validation. This requires the ID on server requests to newly created runners; existing runners keep their original setting. Before rolling back to a server that does not send IDs, checkpoint and release strict-mode session sandboxes with the upgraded server, and drain strict-mode warm sandboxes. Turning the setting off alone does not change existing runners.

**Request limits.** Each authenticated user gets 120 turn submissions, 1,200 event-stream requests, and 2,400 other API requests per minute. Unauthenticated requests default to 600 per minute per IP, with lower limits on some sign-in routes.

#### Measured sizing examples

| Test | Sessions completed | Turns completed | Turn completion p95 | Server peak per pod | Sandbox peak per pod |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 cold, one replica | 1/1 | 3/3 | 196 s | 76m CPU / 266 MiB | 275m CPU / 308 MiB |
| 6 cold, one replica | 6/6 | 18/18 | 110.6 s | 141m CPU / 290 MiB | 421m CPU / 380 MiB |
| 10 cold, one replica | 9/10 | 29/30 | 86.06 s | 244m CPU / 342 MiB | 429m CPU / 399 MiB |
| 16 cold, one replica | 15/16 | 47/48 | 126.20 s | 330m CPU / 362 MiB | 415m CPU / 403 MiB |
| 10 warm, one replica | 10/10 | 30/30 | 54.20 s | 221m CPU / 288 MiB | 496m CPU / 319 MiB |
| 16, two replicas | 16/16 | 48/48 | 68.51 s | 175m CPU / 260 MiB | 438m CPU / 473 MiB |

Each of the two cold runs with a miss had one Codex turn complete after the 240-second cutoff. No run in the table returned HTTP 429 or 5xx. In the two-replica run, 7/16 first allocations hit leftover warm sandboxes and 30 turns streamed through a different replica from the worker. A separate three-replica test with MinIO completed 12/12 turns, including an admitted turn that finished exactly once on another pod after the first pod was killed. PostgreSQL pool samples found no waiters in the warm and two-replica runs.

Warm sandbox readiness was 0.96 seconds at p95, versus 9.04 seconds for the ten-session cold run with the image cached. A digest-pinned pre-pull DaemonSet cut image pulls from about 46 seconds to 8–15 seconds or a cache hit on nodes it reached. During node scale-out, allocations raced the DaemonSet: readiness was 54–78 seconds without pre-pull and 68–71 seconds with it.

A real coding turn running TypeScript and Vite builds concurrently ran out of memory at 1 GiB and finished in 527 seconds at 2 GiB. It reached the 2 GiB cgroup limit including reclaimable cache; anonymous memory fell to about 234 MiB after the tools exited. Use the 4 GiB default as a starting point and measure your builds; the 2 GiB run does not establish a fleet-wide minimum.

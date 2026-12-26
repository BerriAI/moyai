# Deploy Moyai

Moyai runs on Kubernetes next to Temporal and OpenSandbox, and stores its data in PostgreSQL.

During a rolling upgrade, any replica can serve fingerprinted web assets published by another replica using the same PostgreSQL database. Replicas publish their build before serving traffic and keep it available for seven days after its last renewal. HTML is revalidated and remains local to each replica.

For the first upgrade from a version without shared asset support, roll out the new server with the exact currently deployed web build on all replicas before introducing a different web build. Older servers cannot look up assets published by newer ones.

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

[`scripts/install.sh`](../scripts/install.sh) creates the Secrets, then installs Temporal, OpenSandbox, and Moyai with Helm. It asks before changing the cluster and is safe to run again to upgrade or change settings. It needs `kubectl`, `helm`, `tar`, `base64`, `openssl`, and `curl` for downloads.

To try Moyai with an in-cluster PostgreSQL and no ingress:

```bash
curl -fsSL https://raw.githubusercontent.com/BerriAI/moyai/main/scripts/install.sh | bash -s -- --with-postgres
```

Open Moyai with the port-forward the script prints and create the admin account. The bundled PostgreSQL is one pod with one volume and no backups, so use it for evaluation only.

Each part can be placed or skipped on its own:

| To | Pass |
| --- | --- |
| Choose namespaces | `--namespace`, `--temporal-namespace`, `--opensandbox-namespace`, `--sandbox-namespace` |
| Pin versions | `--version`, `--temporal-chart-version`. OpenSandbox is locked to 1.3.1. |
| Use a Temporal you already run | `--temporal-address HOST:PORT` |
| Use an OpenSandbox you already run | `--opensandbox-domain HOST:PORT` with `OPENSANDBOX_API_KEY` set |
| Install only some parts | `--components temporal,moyai` or `--skip opensandbox` |
| Set replicas | `--replicas 2`, or `--min-replicas` and `--max-replicas` for autoscaling |
| Add your own chart values | `--values FILE` or `--set KEY=VALUE` for Moyai; `--temporal-values FILE`; `--opensandbox-values FILE` |
| Preview without changing anything | `--dry-run` |
| Remove the Helm releases | `--uninstall` |

OpenSandbox installs cluster-wide CRDs, so a cluster holds one install; the script stops if it finds another and asks for `--opensandbox-domain` instead. Run `bash install.sh --help` for every option.

## Connect your apps

Once Moyai is running, connect each app from **Settings**:

- Connect [Microsoft Entra ID](connect-entra.md) or [Okta](connect-okta.md) for single sign-on
- [Connect LiteLLM](connect-litellm.md) for models and MCP tools
- [Connect GitHub](connect-github.md)
- [Connect GitLab](connect-gitlab.md)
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
  --gateway-url https://gateway.example.com
```

Then set up HTTPS with your ingress or load balancer to route your public hostname to the `moyai` Service on port `8787`. Stream SSE without buffering and allow WebSocket upgrades if you use computer sessions. Restrict visitor access until you create the first admin, then configure the default model and other application settings under **Settings**. See [Size a production deployment](#size-a-production-deployment) before adding teams.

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

Moyai ships [OpenSandbox 1.3.1](../charts/opensandbox/) with all chart dependencies and image digests. The installer uses the local package in a checkout or downloads it from BerriAI/moyai, then checks its SHA-256 before changing the cluster. For offline installs pass `--opensandbox-chart /path/to/opensandbox-1.3.1.tgz`. Other versions are rejected.

For manual installation, run from the Moyai checkout (or copy the package and adjust `chart`). This creates the same API key in both namespaces. See the mirror instructions below before installing on a restricted cluster.

```bash
chart=charts/opensandbox/opensandbox-1.3.1.tgz
printf '2f78c1c71c21f98679eaf7d1bc18f4515ae34c4b666d867ddd0c4951333fc4b5  %s\n' "$chart" | sha256sum -c - || exit 1

kubectl create namespace opensandbox-system
kubectl create namespace opensandbox
kubectl create namespace moyai
OPENSANDBOX_API_KEY=$(openssl rand -hex 32)
printf '%s' "$OPENSANDBOX_API_KEY" | kubectl -n opensandbox-system create secret generic opensandbox-api-key --from-file=OPENSANDBOX_API_KEY=/dev/stdin
printf '%s' "$OPENSANDBOX_API_KEY" | kubectl -n moyai create secret generic moyai-opensandbox --from-file=OPENSANDBOX_API_KEY=/dev/stdin
unset OPENSANDBOX_API_KEY

helm upgrade --install opensandbox "$chart" \
  -n opensandbox-system --wait --timeout 10m -f - <<'EOF'
base:
  fastSandbox:
    namespaces:
      createSystem: false
opensandbox-server:
  server:
    env:
      - name: OPENSANDBOX_SERVER_API_KEY
        valueFrom:
          secretKeyRef:
            name: opensandbox-api-key
            key: OPENSANDBOX_API_KEY
EOF
```

Moyai uses `opensandbox-server.opensandbox-system.svc.cluster.local:80` over HTTP. Use the default Kubernetes runtime and keep the OpenSandbox service internal. Moyai must be able to reach runner Pods in `opensandbox` on TCP port `8788`; runners must be able to reach Moyai's Service. Unless mirrored, Moyai and runners pull from `ghcr.io` and OpenSandbox pulls from Docker Hub.

If you restrict sandbox egress, allow DNS, Moyai's server for callbacks and relays, your checkpoint bucket if you use S3, GitHub (`github.com` and `api.github.com`) if used, and any package registries required by your workflows. Test a clone, a model turn, and checkpoint restore under that policy.

#### Mirror OpenSandbox images

Copy the `docker.io/opensandbox/` repositories listed in [the packaged defaults](../charts/opensandbox/values.yaml) to the same paths under your mirror. Preserve the **full multi-platform manifests and digests** (for example, use `skopeo copy --all --preserve-digests`). The default install uses `controller`, `server`, `image-committer`, `execd` and `egress`. The file also pins `ingress`, `nodeagent` and all five `fsb-*` images for optional components.

Pass `--opensandbox-registry registry.example.com/team` to the installer. For manual Helm installs, generate the equivalent file and add `-f mirror.yaml` **before** `-f -` above:

```bash
helm show values "$chart" | sed 's|docker\.io/opensandbox/|registry.example.com/team/opensandbox/|g' > mirror.yaml
```

This also rewrites the execd and egress images inside `opensandbox-server.configToml`. If you override that string, start from the mirrored copy: Helm replaces it in full. For authenticated pulls set `imagePullSecrets: [{name: regcred}]` under `opensandbox-controller`, `opensandbox-server` and any enabled `ingress-gateway`, `opensandbox-node-agent` or `fast-sandbox` values. Set `opensandbox-controller.controller.snapshot.imageCommitterPullSecret: regcred` for commit jobs. Create credentials in each workload namespace, including the runner namespace below.

This setting only covers OpenSandbox. Configure Moyai separately below, use `--postgres-image` for evaluation PostgreSQL and `--temporal-values` for Temporal images.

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

Install the latest Moyai chart from the OCI registry. Leave the image settings alone so the server and sandbox runners use the image selected by the chart.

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
   ```

3. Install the chart. Set up HTTPS using your ingress or load balancer to route your public hostname to the `moyai` Service on port `8787` in the `moyai` namespace. Stream SSE without buffering and allow WebSocket upgrades if you use computer sessions. Restrict visitor access until you create the first admin, then configure the default model and other application settings under **Settings**.

   ```bash
   helm upgrade --install moyai oci://ghcr.io/berriai/charts/moyai \
     -n moyai -f moyai-values.yaml
   kubectl -n moyai rollout status deployment/moyai
   ```

4. Open your Moyai URL. On **Set up Moyai**, enter your name, email, and a password of at least 12 characters, then choose **Create admin account**. The setup screen closes once the first admin exists.

### Size a production deployment

Size for peak concurrent sessions, not account count. If 500 developers need up to 200 sessions at once, plan for at least 200 live sandboxes. Ramp real sessions and viewers through your ingress before expanding. Watch HTTP 429s, turn queue time, sandbox startup, and CPU, memory, and database usage.

**Moyai replicas.** Start with the two to five replicas in the example. The HPA scales on CPU and memory utilization relative to the pod's resource requests. Tune `resources.requests` and `autoscaling.maxReplicas` from your pilot. For a fixed replica count, set `autoscaling.enabled: false` and `replicaCount: 2`. Replicas share the same Temporal task queue and PostgreSQL database. Moyai uses PostgreSQL notifications and shares event reads among viewers of the same session on each replica.

**Checkpoints and upgrades.** Use `storage.backend: postgres` as above, or set `storage.backend: s3`, `storage.s3Bucket`, and `storage.s3Region` with credentials available to the Moyai server. For an S3-compatible service, set `storage.s3Endpoint` and make the endpoint reachable from the runners. With S3, files attached in web chat are kept in the same bucket under `uploads/`: the server's credentials need to put, get and delete objects there. Both shared backends support rolling updates. The chart keeps the old pod serving until its replacement is ready. If you tune rollout timing, `rollout.terminationGracePeriodSeconds` must cover `rollout.preStopSeconds`, `rollout.drainSeconds`, and 10 seconds for cleanup. Keep server and runner images on the same release. Do not use `storage.backend: local` with multiple replicas. Before changing backends, copy and verify existing checkpoint archives under the same keys; Moyai does not move them automatically.

**PostgreSQL and Temporal.** Budget up to `database.poolMax` main connections per Moyai replica (default 10, minimum 2) plus up to five more per replica if you store checkpoints in PostgreSQL. Leave room for Temporal, migrations, and operations. With OpenTelemetry enabled, watch `moyai.postgres.pool.waiting` before raising the pool limit; `moyai.postgres.pool.connections` shows idle and in-use connections per pool. Use PostgreSQL with failover and point-in-time recovery, and test restores of the Moyai and both Temporal databases plus any checkpoint bucket. For Temporal availability, start with `server.frontend.replicaCount`, `server.history.replicaCount`, and `server.matching.replicaCount` set to 2 and spread their pods across nodes.

**Sandboxes.** Each default portable sandbox requests 500m CPU and 4 GiB of memory. Two hundred need **100 CPU cores and 800 GiB** before warm sandboxes and system overhead. Enable node autoscaling, check cluster and namespace quotas, and tune per-blueprint CPU/memory requests and limits under **Settings → Runtime**.

By default, the portable blueprint keeps a session's sandbox for 900 idle seconds so the next turn can reuse it. To change this per blueprint, update its idle timeout under **Settings → Runtime** (for example, set `0` to checkpoint and release the sandbox as soon as the session becomes idle after a turn). The session remains available and its next turn restores the checkpoint in a new sandbox. This setting does not change how long unclaimed warm sandboxes stay in the pool.

To checkpoint and release only task sandboxes after each turn, enable **Release task sandboxes after each turn** under **Settings → Runtime**. It is off by default. When enabled, bot tasks (including delegated bot children) and automation tasks release their sandbox as soon as the session becomes idle, overriding their blueprint idle timeout. A later turn restores the checkpoint. Regular sessions, bot chats, and the warm pool keep their existing idle behavior.

The shared warm pool targets 2–10 idle sandboxes by default. Tune the warm-pool min/max bounds under **Settings → Runtime** (`min <= max`, or set both to `0` to disable prewarming). The example enables the runner image pre-pull DaemonSet. If you use a dedicated sandbox node pool, set `sandboxImagePrepull.nodeSelector` and, if needed, `sandboxImagePrepull.tolerations` to match it. Pre-pull helps on nodes it can reach before work arrives; keep warm sandboxes ready for bursts.

**Several sandbox node pools.** With more than one sandbox node group, set `sandboxImagePrepull.pools` to a list of entries, each with a `name`, its own `nodeSelector` (plus `tolerations` or `affinity` when the group is tainted), and optionally its own `images` list. Each entry renders its own DaemonSet, so every node group caches the images it actually runs. When `pools` is set it replaces the single-pool `nodeSelector`, `affinity`, `tolerations`, and `extraImages` fields, which must stay empty; entries inherit `resources`, `priorityClassName`, and `startupTaintKey` unless overridden (an explicit empty `startupTaintKey` opts that pool out). For registry credentials, a pool uses its own `imagePullSecrets` if set (even an empty list), otherwise the non-empty `sandboxImagePrepull.imagePullSecrets` list or the chart-wide `imagePullSecrets`.

**Blueprint images and placement.** In **Settings → Organization → Sandboxes**, add the existing node pools you want Moyai to use, then configure each blueprint's runner image and pool. The blueprint defines what image runs; its assigned pool defines which nodes run it. Multiple blueprints can share a pool. An explicit image wins over the plugin image or shared `opensandbox.sandboxImage` fallback. Helm pre-pull pools are separate: keep their `images` lists in sync with the blueprints assigned to those node groups. Saving in the Admin UI does not update Helm DaemonSets or move running sandboxes.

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

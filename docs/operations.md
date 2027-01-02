# Operate Moyai in production

This guide collects the operational details for running Moyai on Kubernetes: high availability, image caching, workspace sizing, turn recovery, and checkpoint storage. For installation, start with the [deployment guide](deploy.md).

## Kubernetes

Follow the [deployment guide](deploy.md) for installation. For single-process development installs without Temporal, leave `temporal.address` empty.

Roll out the version that adds `temporal.commandSequenceEnabled` with the setting left at its default, `false`. After all workers on the task queue have upgraded to that version or later, set `temporal.commandSequenceEnabled: true` (or `MOYAI_TEMPORAL_COMMAND_SEQUENCE_ENABLED=true` outside Helm) to deduplicate retried signals across continue-as-new. After enabling it, do not roll back to workers that predate the setting: turning it back off does not remove deduplication decisions recorded in workflow history.

The chart defaults to one server replica. Its PodDisruptionBudget blocks voluntary eviction of that replica, so a node drain must wait rather than take Moyai offline. The budget does not protect against a node failure or forced termination.

The chart requires Kubernetes 1.30 or later for the `preStop.sleep` lifecycle hook. On Kubernetes 1.30 through 1.33, the `PodLifecycleSleepAction` feature gate must remain enabled (the default).

For a drainable installation, set `replicaCount: 2` with shared PostgreSQL, external Temporal, shared checkpoint storage (PostgreSQL or S3) and the same session signing secret across replicas. Use OpenSandbox rather than the process-local static endpoint pool. The scheduler requires space on two eligible nodes and prefers separate zones; check that both replicas are Ready on different nodes before draining either node.

With those same requirements, set `autoscaling.enabled: true` to let the HorizontalPodAutoscaler use CPU and memory metrics. The default range is 2–5 pods; adjust `autoscaling.minReplicas` and `autoscaling.maxReplicas` for your cluster. The cluster must provide `metrics.k8s.io`, and both CPU and memory resource requests must be set. The disruption budget and placement rules follow the minimum replica count. Leave capacity for one extra pod during upgrades.

Use Helm with cluster access for autoscaling upgrades. Helm keeps the live Deployment replica count within the HPA bounds. On a fresh install or an offline render, Helm uses `replicaCount` within those same bounds.

For an ALB that registers pod IPs, have the cluster operator label the namespace **before creating pods**. Use `eks.amazonaws.com/pod-readiness-gate-inject=enabled` for EKS Auto Mode or `elbv2.k8s.aws/pod-readiness-gate-inject=enabled` for the self-managed AWS Load Balancer Controller. The namespace is not managed by the chart.

Set `ingress.enabled: true` with `ingress.host` for a chart-managed ALB. If the target group binding does not exist yet, first install with `replicaCount: 0` and autoscaling disabled. Wait for the controller to create the IP target group binding for the Service, then upgrade with the intended replica settings. On existing installs with an externally managed ALB, keep it external and configure the same IP target type, `/api/health` health check and deregistration delay there. Verify that new pods have a target health readiness gate before retiring existing pods.

Keep `rollout.preStopSeconds` longer than the target group's deregistration delay. `rollout.drainSeconds` sets the maximum wait for active HTTP requests (45 seconds by default) via `MOYAI_HTTP_DRAIN_SECONDS`. The chart requires `rollout.terminationGracePeriodSeconds` to cover both delays plus at least 10 seconds for worker and resource cleanup. Increase the grace period if cleanup takes longer. Session event streams reconnect using their last received cursor.

For a chart-managed ALB, extra target group attributes in `ingress.annotations` are preserved, but `ingress.alb.deregistrationDelaySeconds` always sets the deregistration delay.

The chart uses one Moyai image for the server and for OpenSandbox runners. The Deployment starts `node /app/packages/server/dist/index.js`; OpenSandbox starts `node /app/packages/runner/dist/index.js`. By default, the runner follows the server's `image.repository` and `image.tag`. Set `opensandbox.sandboxImage` only if you need a custom sandbox image. If you manage static runner Pods yourself, use the same image with the runner command and set `HOME=/workspace`.

To use one mirror, set `global.imageRegistry` to a registry host or mirror prefix such as `registry.example.com/mirror` (no URL scheme). This replaces the host on built-in image references and prefixes unqualified overrides. For example, the default server moves to `registry.example.com/mirror/berriai/moyai`, and the pre-pull pause image moves to `registry.example.com/mirror/pause:3.10.1`. The setting also applies to the OpenSandbox runner reference and `sandboxImagePrepull.extraImages`. Fully qualified overrides keep their registry unless they exactly match a chart default, including defaults retained by `helm upgrade --reuse-values`.

For private images, set `imagePullSecrets` to a list of `{name: <secret-name>}` entries for existing registry Secrets in the Helm release namespace. The server Deployment and optional sandbox pre-pull DaemonSet use this list. For runner Pods, [set the same pull secret names in the OpenSandbox workload template](deploy.md#pull-runner-images-from-a-private-registry); OpenSandbox does not accept Kubernetes secret references in sandbox create requests.

To supply the Custom ACP harness, extend the runner image with an ACP v1 stdio executable named `moyai-custom-acp` on `PATH` and point `opensandbox.sandboxImage` at that image. Selecting Custom ACP in the UI does not install a package or configure a command. Moyai launches the executable with no arguments per turn because a custom adapter may rely on turn IDs and trace context in its process environment. To register a harness from code with its own name, executable and arguments, see [Add your own harness](custom-harness.md).

Set `opensandbox.readyReserve` to keep a fixed reserve of ready runners for the default blueprint (17–100). The deployment waits for the new image's reserve before routing traffic to it; budget for two reserves during a rolling upgrade. Turns over reserve capacity queue until a warm runner is available instead of cold-creating. For a 20-runner reserve and a 16-turn burst, budget for 56 sandboxes during an image rollout: 224 GiB of sandbox requests at 4 GiB each, plus existing sessions and cluster headroom. Check CPU quota and schedulable node capacity separately before enabling it.

To cache the runner image on Kubernetes sandbox nodes before sessions start, set `sandboxImagePrepull.enabled: true`. Set its `nodeSelector`, `affinity`, and `tolerations` to match where sandbox Pods can run, and optionally set `priorityClassName` and `resources`. Enabling it without any of those three placement values defaults the DaemonSet to the reference sandbox NodePool — `nodeSelector: {karpenter.sh/nodepool: opensandbox-sandboxes}` plus a toleration for the `workload.litellm.ai/opensandbox` taint; setting any placement value replaces that default entirely, so non-Karpenter clusters can point it anywhere. The DaemonSet uses the same runner image as the server's OpenSandbox configuration and rolls out when that reference changes. Prefer an immutable tag or a digest-pinned `opensandbox.sandboxImage`: republishing a mutable tag does not trigger a rollout. A custom image must provide `/bin/true` for the init container.

A plain pre-pull cannot stop the scheduler from placing a runner on a brand-new node before the cache is warm. If your node provisioner can add a NoSchedule startup taint to sandbox nodes (for example `startupTaints` on a Karpenter NodePool), set `sandboxImagePrepull.startupTaintKey` to that taint's key: the DaemonSet then tolerates it, runs its final init step on the runner image itself — so the kubelet must have that exact reference cached before the step can start — waits for the node to report Ready, and only then removes the taint from its own node. Pods that do not tolerate the key, including sandbox runners, stay unschedulable until then, and a failed pull leaves the node gated rather than serving cold sessions. This renders a ServiceAccount plus a ClusterRole/Binding with `get`/`patch` on nodes (node patch cannot be scoped narrower by RBAC; the helper only removes its configured key, and its projected token is mounted into that one init container). The runner image must provide `node` for this step. Use `sandboxImagePrepull.extraImages` to keep additional references cached — typically the outgoing release while a rollover's rollback window is open, so a rollback never pulls on the session path. Keep sandbox Pod tolerations limited to your regular sandbox taint; tolerating the startup taint would bypass the gate.

If the pre-pull DaemonSet needs different registry credentials, set `sandboxImagePrepull.imagePullSecrets` to a non-empty list to override the chart-wide list for that DaemonSet. If your cluster cannot reach `registry.k8s.io`, set `sandboxImagePrepull.pauseImage` to the full image reference for your mirror of `registry.k8s.io/pause:3.10.1`.

## Size OpenSandbox workspaces

Set `opensandbox.blueprintResources` in your Helm values to size new sandboxes by blueprint ID.
For a Java workload with a 16 GiB heap, this example gives the default workspace 4 CPUs
and 32 GiB for the JVM, build tools and runner. It also increases the KVM workspace's memory.

```yaml
opensandbox:
  blueprintResources:
    portable-default:
      cpu: "4"
      memory: 32Gi
    fast-sandbox-kvm:
      memory: 16Gi
```

Specify CPU in cores or millicores (`500m`) and memory with a unit (`512Mi`, `16Gi`).
Omitted fields inherit the blueprint defaults of `1` CPU and `4Gi` for `portable-default`,
or `2` CPUs and `4Gi` for `fast-sandbox-kvm`. After the rollout, check `cpuLimit`, `cpuRequest`,
`memoryLimit`, and `memoryRequest` with `GET /api/blueprints`. Existing sandboxes pick up the new size on their
next allocation.

Kubernetes schedules on CPU requests and throttles at CPU limits. By default `portable-default`
still requests `500m` and can burst up to `1` CPU when node capacity is available.
`portable-default` reserves `4Gi` of memory by default, or its memory limit if lower, and can burst
up to that limit when node memory is available. `fast-sandbox-kvm` requests its full CPU and memory
limits by default. Set a blueprint's Memory request in the admin blueprint dialog or
`memoryRequest` in the runtime settings API (`PUT /api/admin/settings/runtime`) to override
its reservation without changing the limit.
Setting `cpu` keeps the legacy sizing: the sandbox then reserves the explicit limit you set.
Add `cpuRequest` (at most `cpu`) to reserve less than the limit and keep bursting:

```yaml
opensandbox:
  blueprintResources:
    portable-default:
      cpu: "2"
      cpuRequest: 500m
```

A memory-only override keeps the default `500m` CPU request for `portable-default`.

### Reserve node disk for sandboxes

By default a sandbox carries no `ephemeral-storage` request or limit, so Kubernetes schedules
sandboxes without accounting for the disk their writable layer and `emptyDir` volumes use. When
a node then runs low on disk, the kubelet evicts sandbox Pods and the affected sessions fall back
to their last checkpoint. To make the scheduler reserve disk per sandbox, set
`ephemeralStorageRequest` for the blueprint in the runtime settings API
(`PUT /api/admin/settings/runtime`):

```json
{ "blueprints": { "portable-default": { "ephemeralStorageRequest": "20Gi" } } }
```

Quantities need a unit (`512Mi`, `20Gi`). Send `null` to clear an override. Size the request to
what a typical sandbox writes, and check it against the allocatable `ephemeral-storage` of your
sandbox nodes: a request larger than any node can offer leaves sandboxes unschedulable, and each
request lowers how many sandboxes fit on a node.

`ephemeralStorageLimit` is optional and unset by default. It is a hard cap: the kubelet evicts
any sandbox that writes more than the limit, and that session falls back to its last checkpoint.
Set it only if you want a runaway sandbox evicted on its own before it puts the whole node under
disk pressure. A request must not exceed the limit, and a limit without a request reserves the
full limit. Both settings apply to sandboxes created after the change. Check the effective values
with `GET /api/blueprints`.

The chart's top-level `resources` sets the Moyai server size. If you use
`opensandbox.staticEndpoints`, set resources on the runner Pods directly.

For web chat attachments, set `MOYAI_INTERNAL_URL` on static runners to the Moyai server URL reachable from the runner. Include its hostname in `MOYAI_ALLOWED_GATEWAY_HOSTS` if you use an allowlist. OpenSandbox sets the internal URL automatically.

For static runner pools, set `runnerBind.existingSecret` and `runnerBind.secretKey` to
an operator-created Secret and its Ed25519 private PEM key in the server's namespace.
Set `MOYAI_RUNNER_BIND_PUBLIC_KEY` to the matching public PEM in each static runner's
deployment. Do not give the private key to runners. New OpenSandbox runners receive
the public key and `MOYAI_ALLOWED_CHECKPOINT_ORIGINS` at creation. A signed bind supplies the origins
to static runners. Drain and upgrade static pools with the server together: old pool
servers cannot bind new runners, and new servers with a signing key do not send unsigned
requests to old runners. Upgrade the OpenSandbox provider before switching the runner
image: new runners without provisioned origins refuse HTTP(S) checkpoint transfers.
Replace running OpenSandbox runners as sessions finish so fresh allocations pick up the
checkpoint configuration. Local `file:` checkpoints do not require an origin.

## Prepare repository workspaces

Operators can set `opensandbox.blueprintPrepareCommands` in Helm (or set
`MOYAI_BLUEPRINT_PREPARE_COMMANDS` to a JSON object mapping blueprint IDs to command arrays):

```yaml
opensandbox:
  blueprintPrepareCommands:
    portable-default:
      - mkdir -p "$HOME/.cache/build-tools"
```

Configure a runner binding key as above before enabling setup and use runners that
have the matching public key and support workspace preparation. Only add trusted
commands, and never put secrets in the command list. Moyai runs setup from the
workspace root in Bash after writing the authorized repository catalog
(`.moyai/repositories.json`) and before starting the harness. The Git credential helper
is available if setup needs to clone an authorized repository. Repositories are not
automatically cloned.

The list has a two-minute total timeout and stops on command failure. The session
shows bounded setup output; do not print secrets. A failed setup does not stop the
harness. A live workspace skips a command list after it succeeds and retries failed
or timed-out setup on later turns. Write commands that are safe to repeat after
a partial failure. A newly restored workspace runs setup again because
checkpoints can omit installed dependencies.

## Recover turns after a worker restart

Each Moyai server Pod runs the API and a Temporal worker together, sharing `nodeSelector` and `podLabels`. The worker uses plaintext gRPC, so use a trusted network. On upgrade, drain any turns started in process before switching all replicas together. Startup requires PostgreSQL and a reachable Temporal service.

When `temporal.address` is set in Helm, the task queue defaults to `<release namespace>-<moyai fullname>-sessions`. Use a dedicated queue for each deployment and share it across replicas. Leaving `temporal.address` empty disables the Temporal worker for single-process development installs.

Outside Helm, `MOYAI_TEMPORAL_ADDRESS` defaults to `127.0.0.1:7233` and `MOYAI_TEMPORAL_TASK_QUEUE` to `moyai-sessions`. Both setups default `MOYAI_TEMPORAL_NAMESPACE` to `default`.

Moyai commits each run, user message and pending command together. The relay signals one workflow per session. Turns execute in order and approval and interrupt signals can reach the current turn. Temporal receives command identifiers and the action kind. The worker loads credentials at dispatch and reads output from the runner. API replicas serve the committed Postgres event log over SSE. Use shared checkpoint storage and the same session secret across replicas.

After a worker exits, a replacement reconnects to the same sandbox and reads from the last committed event. If admission never reached the runner, the replacement can submit the same turn against the same runner reservation. An already admitted turn is not started again. The runner retains up to 8 MiB of the current or most recent turn. If the runner or cursor is gone, Moyai reports an uncertain outcome. Check the workspace and external actions before submitting a new turn. A portable checkpoint restores files and native conversation state on a later allocation. It cannot restore an interrupted process.

## Checkpoint storage

Runners upload and download workspace checkpoints with short-lived signed URLs. Choose the backend with `MOYAI_CHECKPOINT_STORAGE` (Helm: `storage.backend`):

| Backend | When | Notes |
| --- | --- | --- |
| `s3` | Default when `MOYAI_S3_BUCKET` is set | Direct presigned S3 URLs. Bring your own bucket, region (`MOYAI_S3_REGION`) and optional endpoint (`MOYAI_S3_ENDPOINT`). No size limit from Moyai. |
| `postgres` | Server default without a bucket; Helm default with a database and no bucket | Moyai relays signed transfers into PostgreSQL (`DATABASE_URL`). The server fails at startup if a prerequisite is missing; Helm requires `database.existingSecret` or `database.url` and `auth.mode` set to `proxy`, `litellm`, or `accounts`. |
| `local` | Explicit server setting; Helm default with neither a bucket nor a database | Files under `MOYAI_LOCAL_CHECKPOINT_DIR` on one machine, for single-process development. The server never falls back to it. The chart rejects it with `replicaCount > 1` or when autoscaling can create more than one replica. |

A session's workspace is saved about 30 seconds after a turn ends, while its sandbox keeps running, and again when the idle timeout releases the sandbox. If the sandbox is lost in between, the next turn restores the latest save. The first save is skipped when the archive takes more than 15 seconds to build or is over 64 MiB, so large workspaces are saved only on release. Work from a turn still in progress is not saved, and neither are files outside the workspace, such as `/tmp`.

Files attached in web chat follow the same choice. With `s3` the server streams each file into the bucket under `uploads/` and reads and deletes it there, so its credentials need `s3:PutObject`, `s3:GetObject` and `s3:DeleteObject` on the bucket. Otherwise the files are kept in PostgreSQL. A file is read from where it was saved, so files already in PostgreSQL stay available after you add a bucket.

Helm uses `Recreate` for local storage: updates cause downtime rather than letting two pods serve different local checkpoint sets. Local checkpoints do not survive pod replacement. PostgreSQL and S3 keep `RollingUpdate`.

The PostgreSQL relay stores each archive as a manifest plus ordered 1 MiB `bytea` chunks (`checkpoint_archives`, `checkpoint_chunks`, created at startup). Uploads stream into one transaction and become visible only when every byte is committed; a failed, oversized, mismatched or disconnected upload publishes nothing, and replacing an archive swaps it atomically. Downloads stream from a single consistent snapshot, return `404` when the archive does not exist, and release their connection when the caller disconnects. PostgreSQL archives are capped at 1 GiB by default; lower the cap under **Settings → Runtime** if needed. The local development relay stays at 64 MiB. A PostgreSQL relay transfer lasts at most 5 minutes, and each server runs at most 4 transfers at a time on a separate small connection pool (`503` with retry when busy). Plan for roughly 5 extra database connections per server replica, archive storage in PostgreSQL, and temporary archive space on each runner. Transfer URLs are bearer credentials, so keep them out of logs.

Retention: every 10 minutes each server removes up to 250 archives that no session references (`sessions.latest_checkpoint_key`, including sessions that share a key after a harness switch) and that were uploaded more than 24 hours ago. Archives are never removed because a session is old or deleted, only because nothing references them.

**Migrating.** Checkpoints are not copied automatically between backends, and Moyai never reads a pod-local directory as a fallback. Before switching backends, copy existing archives to the destination under the same keys.

For a local-to-PostgreSQL cutover, save any smaller checkpoint size cap under **Settings → Runtime** first, then drain active turns and stop all session, checkpoint and destination archive writers. Before Helm replaces the source pod, stage a read-only copy of its `MOYAI_LOCAL_CHECKPOINT_DIR`, preserving the full relative key of each archive. From a built Moyai checkout, set `DATABASE_URL` for the session database (the migration script reads the saved runtime checkpoint cap from PostgreSQL), then run:

```sh
node packages/server/dist/runtime/checkpoint-migrate-local.js /path/to/staged-checkpoints
```

Only change `storage.backend` after the command succeeds. It copies referenced archives under their existing keys and verifies the stored length and SHA-256. It leaves the source and session pointers unchanged and refuses missing, oversized, or mismatched archives. On failure, keep the source and do not cut over. After correcting the issue, rerun the command; matching destination copies are verified rather than overwritten. Keep writers stopped until the cutover completes.

To run the two-replica handoff tests locally, start `temporal server start-dev` and use a dedicated PostgreSQL test database. The test role needs `CREATEDB`: each handoff fixture creates and drops its own database to isolate both rows and Postgres notifications.

```bash
npm run build
MOYAI_TEST_DATABASE_URL=postgresql://localhost:5432/moyai_test \
  MOYAI_TEST_TEMPORAL_ADDRESS=127.0.0.1:7233 npm test -w @moyai/server
```

OpenSandbox renews active leases every minute, including during permission waits. The idle reaper uses the blueprint timeout after activity stops. The server prewarms the default blueprint; other blueprints start on demand. Set `opensandbox.warmPoolMin` and `opensandbox.warmPoolMax` in Helm (`MOYAI_OPENSANDBOX_WARM_POOL_MIN` and `MOYAI_OPENSANDBOX_WARM_POOL_MAX` in the environment). They default to 2 and 10, accept any non-negative integer with `warmPoolMin <= warmPoolMax`, and can both be set to 0 to disable prewarming. The legacy `warmPoolSize` / `MOYAI_OPENSANDBOX_WARM_POOL_SIZE` still sets the minimum if no explicit minimum is set; when `warmPoolMax` is unset, legacy 0 disables the pool and values above 10 also raise `warmPoolMax` to match.

The pool's refill target rises by one per default-blueprint allocation in the last minute, up to the maximum. As demand falls, refills retire ready idle sandboxes above the target without counting in-progress reservations as ready. The `opensandbox.warmPoolMaxConcurrentCreates` / `MOYAI_OPENSANDBOX_WARM_POOL_MAX_CONCURRENT_CREATES` setting caps background creates per replica (default 3, minimum 1). Replicas using the same PostgreSQL database and `MOYAI_INTERNAL_URL` share the pool's demand and capacity, including in-progress reservations. Without PostgreSQL, the pool is local to the server process.

Moyai's approval button selects an offered one-time permission. The runner cancels requests that offer only persistent access.

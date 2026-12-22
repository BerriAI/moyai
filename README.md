# Moyai

Self-hosted orchestration layer for coding harnesses (Claude Code, Codex, Hermes, OpenCode, Pi, and custom ACP harnesses) running inside isolated sandboxes on Kubernetes.

**Installing Moyai?** [Deploy Moyai](docs/deploy.md) on Kubernetes with one script, then connect [Microsoft Entra ID](docs/connect-entra.md) or [Okta](docs/connect-okta.md), [LiteLLM](docs/connect-litellm.md), [GitHub](docs/connect-github.md) or [GitLab](docs/connect-gitlab.md), and [Slack](docs/connect-slack.md), and [add users and teams](docs/users-and-teams.md).

## Architecture

```
packages/
  shared/   # Zod schemas, ACP/runner protocol, harness & blueprint catalogs
  runner/   # In-sandbox TypeScript ACP v1 runner, activity probe, workspace checkpointing
  server/   # Fastify API, Temporal session worker, Drizzle/Postgres, OpenSandbox SDK, LiteLLM, OTel
  web/      # Moyai React 19 / Vite / Tailwind / shadcn UI
charts/
  moyai/    # Portable Kubernetes (default) and Fast Sandbox (Firecracker KVM) Helm chart
```

### Runtime Profiles

- **Portable Kubernetes (`portable`, default)**: Warm Kubernetes Pod pool via OpenSandbox (`@alibaba-group/opensandbox`) or namespace-local StatefulSet warm endpoints. Works on any standard EKS/GKE/AKS cluster without KVM or privileged host access.
- **Fast Sandbox (`fast-sandbox`, optional)**: Same Moyai control plane and runner protocol backed by Firecracker microVM slots (`charts/moyai/values-fast-sandbox.yaml`).

### Core Guarantees

- **Single authoritative writer**: Monotonic `writerEpoch` fenced at the runner (`409` on stale writers).
- **Idempotent mutations**: `(sessionId, operationKey)` deduplication for runs and `(provider, deliveryId)` deduplication for webhooks.
- **Disconnect-resilient execution**: Runs execute in the background independent of browser tabs; SSE reconnects replay from `afterSeq` / `Last-Event-ID`.
- **Safe idle reaping**: Activity probe checks active turns and background processes before release; failed checkpoint persistence retains the sandbox.
- **AI gateway attribution**: Every model call carries user, team, session, run, harness, and W3C `traceparent` headers.

## Quick Start

```bash
npm ci
npm run typecheck
npm test
npm run build
```

Moyai runs turns through Temporal by default. For local development, start a Temporal dev server in a separate terminal with `temporal server start-dev`. Point `DATABASE_URL` at a local PostgreSQL database the server can create tables in.

```bash
export DATABASE_URL=postgresql://localhost:5432/moyai
export MOYAI_CHECKPOINT_STORAGE=local
npm run dev       # Control plane + built UI on http://127.0.0.1:8787
npm run dev:web   # Vite dev server with /api proxy on http://127.0.0.1:5173
```

For single-process development, `MOYAI_CHECKPOINT_STORAGE=local MOYAI_TEMPORAL_ENABLED=false npm run dev` runs turns in process and uses memory when `DATABASE_URL` is unset. In this mode a server restart can strand a turn.

### Desktop app

Prefer an app to a browser tab? [Run the macOS desktop app](docs/desktop.md) or [the iOS app](docs/ios.md).

### Computer

In a Codex or Claude Code chat, use **Computer** to watch the sandbox desktop, take control, and return it to the harness. [Try a handoff or test the runner image](docs/computer.md).

### Skills and connectors

Sign in with a linked LiteLLM account. Open **Skills** in the sidebar and select **Add skill** to see how to register a skill in LiteLLM Skills Hub. A LiteLLM proxy admin reviews submissions from internal users. After publication, select **Refresh** in Moyai.

Select a skill to preview it, then choose **Use in chat**. You can also type `/` to pick a skill or `@` to mention a connector. Check that its name appears in blue before sending.

In a regular chat, Claude Code and Codex can search for a relevant skill even if you don’t name it. A selected skill applies to that message. If a skill is missing, check access for the current LiteLLM team and confirm that the skill has a downloadable `SKILL.md`.

OpenSandbox sets `MOYAI_PUBLIC_URL` on new runners automatically. For a static runner, set it to the same HTTPS address as the Moyai server and restart the runner. It must be able to reach Moyai at that address.

### Session lookup

In an interactive chat, ACP harnesses that advertise HTTP MCP get a `sessions` MCP server with two read-only tools: `search_sessions` (title and conversation text search) and `read_session` (paged transcript reads). Both are scoped to the session owner: the harness can see exactly the sessions its user can already see, nothing more. Access is granted per turn with a run-scoped token that expires when the turn finishes, and bot turns never receive it. Ask the harness things like “find my session about the Helm migration and summarize what we decided.”

### Bot chats and automations

Open **Bots → Chat** to resume your private conversation with a bot. Moyai keeps one chat per user and bot. The ACP harness owns the conversation and resumes its native session. Bot instructions apply on each turn.

- **Run in background** starts a separate session with its own workspace. Give it the context it needs. ACP adapters that advertise HTTP MCP can also call `delegate_task` during a bot chat. The runner must be able to reach `MOYAI_PUBLIC_URL`.
- The chat receives the task link and its first turn’s result. Open a task to continue working in its session.
- Select a bot under **Automations** to deliver results to the automation owner’s chat. The bot’s concurrent task limit covers manual, delegated and automated tasks. Set it to zero for chat only. Automations also enforce their own concurrency limit. An occurrence at capacity is skipped.

With Temporal enabled, Moyai reconciles cron automations into Temporal Schedules on startup and after edits. Grant the worker permission to manage schedules. Use the same timezone, task queue and signing secret across replicas. Replace all process-local schedulers together during an upgrade to avoid duplicate runs. Single-process mode uses Croner locally.

#### Optional Hindsight memory

To share decisions across a bot's chat, background tasks and automations, connect Hindsight's HTTP MCP server. Set `MOYAI_HINDSIGHT_MCP` on the Moyai server to a JSON object keyed by session user ID and then bot ID. In Helm, set `hindsight.existingSecret` to a Secret containing that key.

```json
{
  "user-id": {
    "bot-id": { "url": "https://memory.example.org/mcp/release-bot/", "token": "<scoped-token>" }
  }
}
```

Only matching sessions receive the configured endpoint. Use a separate bank per user and bot. The `/mcp/<bank>/` path selects the bank. Enforce access with an isolated tenant or a credential restricted to that bank. The runner receives this credential directly. For self-hosted Hindsight, limit tools with `HINDSIGHT_API_MCP_ENABLED_TOOLS=retain,recall,reflect`. If runners use `MOYAI_ALLOWED_GATEWAY_HOSTS`, include the Hindsight hostname.

An ACP adapter with HTTP MCP support exposes these tools to the harness, which decides when to use memory. For example, add “Recall relevant decisions from Hindsight before starting work. Retain confirmed decisions and final outcomes. Omit secrets.” to the bot's instructions. Hindsight indexes retained content asynchronously.

### Kubernetes

Follow the [deployment guide](docs/deploy.md) for installation. For single-process development installs without Temporal, leave `temporal.address` empty.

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

For private images, set `imagePullSecrets` to a list of `{name: <secret-name>}` entries for existing registry Secrets in the Helm release namespace. The server Deployment and optional sandbox pre-pull DaemonSet use this list. For runner Pods, [set the same pull secret names in the OpenSandbox workload template](docs/deploy.md#pull-runner-images-from-a-private-registry); OpenSandbox does not accept Kubernetes secret references in sandbox create requests.

To supply the Custom ACP harness, extend the runner image with an ACP v1 stdio executable named `moyai-custom-acp` on `PATH` and point `opensandbox.sandboxImage` at that image. Selecting Custom ACP in the UI does not install a package or configure a command. Moyai launches the executable with no arguments per turn because a custom adapter may rely on turn IDs and trace context in its process environment.

Set `opensandbox.readyReserve` to keep a fixed reserve of ready runners for the default blueprint (17–100). The deployment waits for the new image's reserve before routing traffic to it; budget for two reserves during a rolling upgrade. Turns over reserve capacity queue until a warm runner is available instead of cold-creating. For a 20-runner reserve and a 16-turn burst, budget for 56 sandboxes during an image rollout: 224 GiB of sandbox requests at 4 GiB each, plus existing sessions and cluster headroom. Check CPU quota and schedulable node capacity separately before enabling it.

To cache the runner image on Kubernetes sandbox nodes before sessions start, set `sandboxImagePrepull.enabled: true`. Set its `nodeSelector`, `affinity`, and `tolerations` to match where sandbox Pods can run, and optionally set `priorityClassName` and `resources`. Enabling it without any of those three placement values defaults the DaemonSet to the reference sandbox NodePool — `nodeSelector: {karpenter.sh/nodepool: opensandbox-sandboxes}` plus a toleration for the `workload.litellm.ai/opensandbox` taint; setting any placement value replaces that default entirely, so non-Karpenter clusters can point it anywhere. The DaemonSet uses the same runner image as the server's OpenSandbox configuration and rolls out when that reference changes. Prefer an immutable tag or a digest-pinned `opensandbox.sandboxImage`: republishing a mutable tag does not trigger a rollout. A custom image must provide `/bin/true` for the init container.

A plain pre-pull cannot stop the scheduler from placing a runner on a brand-new node before the cache is warm. If your node provisioner can add a NoSchedule startup taint to sandbox nodes (for example `startupTaints` on a Karpenter NodePool), set `sandboxImagePrepull.startupTaintKey` to that taint's key: the DaemonSet then tolerates it, runs its final init step on the runner image itself — so the kubelet must have that exact reference cached before the step can start — waits for the node to report Ready, and only then removes the taint from its own node. Pods that do not tolerate the key, including sandbox runners, stay unschedulable until then, and a failed pull leaves the node gated rather than serving cold sessions. This renders a ServiceAccount plus a ClusterRole/Binding with `get`/`patch` on nodes (node patch cannot be scoped narrower by RBAC; the helper only removes its configured key, and its projected token is mounted into that one init container). The runner image must provide `node` for this step. Use `sandboxImagePrepull.extraImages` to keep additional references cached — typically the outgoing release while a rollover's rollback window is open, so a rollback never pulls on the session path. Keep sandbox Pod tolerations limited to your regular sandbox taint; tolerating the startup taint would bypass the gate.

If the pre-pull DaemonSet needs different registry credentials, set `sandboxImagePrepull.imagePullSecrets` to a non-empty list to override the chart-wide list for that DaemonSet. If your cluster cannot reach `registry.k8s.io`, set `sandboxImagePrepull.pauseImage` to the full image reference for your mirror of `registry.k8s.io/pause:3.10.1`.

### Size OpenSandbox workspaces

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
or `2` CPUs and `4Gi` for `fast-sandbox-kvm`. After the rollout, check `cpuLimit`, `cpuRequest`
and `memoryLimit` with `GET /api/blueprints`. Existing sandboxes pick up the new size on their
next allocation.

Kubernetes schedules on CPU requests and throttles at CPU limits. By default `portable-default`
still requests `500m` and can burst up to `1` CPU when node capacity is available. Memory always
requests its full limit, and `fast-sandbox-kvm` requests its full CPU limit by default.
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

### Prepare repository workspaces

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

### Recover turns after a worker restart

Each Moyai server Pod runs the API and a Temporal worker together, sharing `nodeSelector` and `podLabels`. The worker uses plaintext gRPC, so use a trusted network. On upgrade, drain any turns started in process before switching all replicas together. Startup requires PostgreSQL and a reachable Temporal service.

When `temporal.address` is set in Helm, the task queue defaults to `<release namespace>-<moyai fullname>-sessions`. Use a dedicated queue for each deployment and share it across replicas. Leaving `temporal.address` empty disables the Temporal worker for single-process development installs.

Outside Helm, `MOYAI_TEMPORAL_ADDRESS` defaults to `127.0.0.1:7233` and `MOYAI_TEMPORAL_TASK_QUEUE` to `moyai-sessions`. Both setups default `MOYAI_TEMPORAL_NAMESPACE` to `default`.

Moyai commits each run, user message and pending command together. The relay signals one workflow per session. Turns execute in order and approval and interrupt signals can reach the current turn. Temporal receives command identifiers and the action kind. The worker loads credentials at dispatch and reads output from the runner. API replicas serve the committed Postgres event log over SSE. Use shared checkpoint storage and the same session secret across replicas.

After a worker exits, a replacement reconnects to the same sandbox and reads from the last committed event. If admission never reached the runner, the replacement can submit the same turn against the same runner reservation. An already admitted turn is not started again. The runner retains up to 8 MiB of the current or most recent turn. If the runner or cursor is gone, Moyai reports an uncertain outcome. Check the workspace and external actions before submitting a new turn. A portable checkpoint restores files and native conversation state on a later allocation. It cannot restore an interrupted process.

### Checkpoint storage

Runners upload and download workspace checkpoints with short-lived signed URLs. Choose the backend with `MOYAI_CHECKPOINT_STORAGE` (Helm: `storage.backend`):

| Backend | When | Notes |
| --- | --- | --- |
| `s3` | Default when `MOYAI_S3_BUCKET` is set | Direct presigned S3 URLs. Bring your own bucket, region (`MOYAI_S3_REGION`) and optional endpoint (`MOYAI_S3_ENDPOINT`). No size limit from Moyai. |
| `postgres` | Server default without a bucket; Helm default with a database and no bucket | Moyai relays signed transfers into PostgreSQL (`DATABASE_URL`). The server fails at startup if a prerequisite is missing; Helm requires `database.existingSecret` or `database.url` and `auth.mode` set to `proxy`, `litellm`, or `accounts`. |
| `local` | Explicit server setting; Helm default with neither a bucket nor a database | Files under `MOYAI_LOCAL_CHECKPOINT_DIR` on one machine, for single-process development. The server never falls back to it. The chart rejects it with `replicaCount > 1` or when autoscaling can create more than one replica. |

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

## Sign in with LiteLLM Gateway

To let users sign in through LiteLLM instead of using Moyai accounts and Okta, set `auth.mode=litellm` and point `gateway.apiBase` at a gateway that supports hosted sign-in and publishes `/.well-known/litellm-cli-auth`. Connect Moyai's public HTTPS URL in the LiteLLM dashboard (`moyai_url`). The callback is `/auth/litellm/callback`. Users choose a team during sign-in and use its models and MCP tools without a virtual key.

Outside Helm, set `MOYAI_AUTH_MODE=litellm`, `LITELLM_API_URL`, `MOYAI_PUBLIC_URL`, `MOYAI_SESSION_SECRET`, and `DATABASE_URL`. Moyai accepts the gateway URL with or without `/v1`. It registers automatically or accepts an existing `MOYAI_GATEWAY_LOGIN_REGISTRATION` for the same gateway and callback. In-memory mode keeps sign-ins for the lifetime of one process.

Moyai uses authorization code with S256 PKCE and signs hosted requests with a per-login DPoP key. Runners receive a credential for the active run and selected model, valid for up to one hour. Each team has separate Moyai sessions and automations. Signing out ends the grant immediately in Moyai and requests revocation in LiteLLM. Sign in again after seven days or when LiteLLM rejects renewal. HTTP loopback callbacks are for local development and can receive LiteLLM's CLI bearer grant.

### Calling other models from scripts

In an interactive session with delegated LiteLLM access, the harness keeps its selected chat model. Scripts can use `MOYAI_LITELLM_BASE_URL` (already includes `/v1`) and `MOYAI_LITELLM_API_KEY` as a bearer token. These connect to a runner-local relay that checks the current turn and the user's model list for each request. A shared service account or a password login cannot grant script access.

Use `GET /models` to discover available models. Scripts can call any inference endpoint the gateway serves, including `/videos`, `/audio/speech` and `/rerank`. Provider passthroughs such as `/fal_ai` also work from the same host without `/v1`. LiteLLM decides which routes count as inference, so new endpoints need no Moyai update. Sign-in through your own identity provider carries the user's full gateway role, so for routes beyond chat, embeddings, images and transcription Moyai uses a one-hour LiteLLM key limited to inference (`key_type: llm_api`). Those users must be allowed to create keys: LiteLLM denies this to team members by default, so grant the team the `/key/generate` member permission. LiteLLM can also require `allowed_passthrough_routes` on the team for a passthrough. The key appears in LiteLLM as `moyai-scripts-…` and never enters the sandbox. MCP and gateway administration are never available here. Realtime WebSockets are not supported. Scripts handle their own output files. Use `generate_image` for a private preview in the transcript.

## Slack workspace bot

Open **Settings → Connections → Workspace apps → Slack → Connect Slack** and follow [Connect Slack](docs/connect-slack.md) to install and test the workspace bot.

Moyai verifies incoming Slack events and stores the app credentials and OAuth tokens encrypted in PostgreSQL. **Disconnect** removes the stored installation and stops delivery.

Mention Moyai or send a DM. For longer tasks, Moyai acknowledges the request and replies when it needs your input or has a result. Click `[↗︎]` on a reply to follow the work in Moyai. You can ask follow-ups without another mention.

To share files, attach a screenshot and ask Moyai to review it or ask for a demo recording in the thread. For an existing Slack app, an admin can add the `files:read` and `files:write` bot scopes under **OAuth & Permissions** and reinstall the app. Text still works without these scopes.

Invite Moyai to a channel and @mention it with a task. Choose **Link Slack profile** in the private prompt, sign in if asked, and confirm your profile. Moyai updates that prompt with the confirmation. It picks up your latest mention if it’s a task you haven’t edited or deleted, and reads what was added under it in the thread. Prompts like `/review` resume automatically. Send Slack controls like `!model` again after linking.

You can also send `link` in a DM and paste the five-minute code into **Settings → Connections → Your accounts → Slack**. Moyai confirms code links and plain links from separately installed bots in a DM. Send `unlink` in a DM to disconnect.

If your profile is already linked and Moyai asks you to sign in again, choose **Sign in to Moyai** within five minutes. Sign in with the same Moyai account. The confirmation tells you whether Moyai picked up your message or you need to resend it.

Linked teammates in the channel can direct your session by default. To keep a session to yourself, choose **Only me** under **Who can steer my Slack threads**; then reply `@Moyai allow @teammate` or `@Moyai revoke @teammate` to change access in one thread. Teammates work in your session with your enabled tools. You keep control of approvals.

In a Slack thread, send `!model` or `@Moyai !model` to see the current harness and model. Use `!model <model-id>` to change the model for the next turn and for new web and Slack sessions. Use `!harness <harness> [model-id]` to continue the thread in a linked session with another harness. Only the session owner can change the harness or model. Send `!help` for the full list. Every command also takes `/` when you tag Moyai, for example `@Moyai /model`. Slack intercepts a bare `/model`, so use `!model` there. Other slash text, such as `@Moyai /review`, goes to the harness as a prompt.

In the web composer, type `!help` or `/help` to see the available commands. Both prefixes work for `!model`, `!harness` and `!flag <what you expected>`. Use `!profile`, `!allow` and `!revoke` in Slack.

Moyai replies in the same thread or DM. To start a separate thread, tag a channel you and Moyai both belong to, for example `@Moyai post the summary in #releases`. Only the session owner can do this, and only in a workspace channel. If a teammate has steered the current turn, wait for it to finish first.

To continue a web chat in Slack, open the session’s **… → Sync with Slack** menu. Choose **Direct message (you)** or a workspace channel you and Moyai both belong to. Moyai posts the session title and link. Reply in that thread to continue with the same context. Use **View Slack conversation** to return to the thread.

After you sync, Moyai also posts each new message you send on the web in that thread, including follow-ups while the harness works on a web message. Everyone in a synced channel can see them. Earlier messages, attachments and the harness’s answers to web messages stay in Moyai. If a message cannot be shared, for example because you left the channel or replies are paused with `@Moyai sleep`, it stays in Moyai and the web chat says so.

Web chat in a session you started in Slack stays private. To share something from it, ask Moyai to post in a channel you and the bot both belong to. With LiteLLM sign-in, you can enable personal Gateway tools when you link Slack.

Ask Moyai to find a phrase or filename in a channel or thread. From a workspace channel, it can also search public channels in that workspace that you and the bot both belong to. From a DM or web chat, you can also search private channels you share with the bot. Slack Connect requests stay in the original channel. Moyai does not index your workspace or search DMs.

For an existing app, open **Settings → Connections → Workspace apps → Slack → Manage**. Add the `message.channels` and `message.groups` events and the `channels:history`, `groups:history`, `channels:read` and `groups:read` bot scopes, then reinstall the app.

If a mention starts a session in an existing thread, Moyai includes a bounded excerpt of earlier thread messages in the first prompt. If Slack does not let the bot read the thread, Moyai starts with the mention alone.

For deployment operators: the Slack callback needs Moyai's public HTTPS URL, and Slack must be able to POST to `/hooks/slack/events` without interactive proxy authentication. PostgreSQL and a persistent `MOYAI_SESSION_SECRET` are required for encrypted storage. To supply an app ahead of time, optionally set `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, and `SLACK_SIGNING_SECRET` on the server. No Slack environment variables are needed when setting up an app in Moyai.

### Microsoft Teams (preview)

Moyai can also run as a Microsoft Teams bot. Teams needs PostgreSQL, `MOYAI_SESSION_SECRET`, and Moyai on a public HTTPS URL.

**Add to Microsoft Teams.** An admin opens **Settings → Connections → Workspace apps → Microsoft Teams** and chooses **Add to Microsoft Teams**. Moyai shows a code; the admin copies it, signs in at microsoft.com/devicelogin, and approves Moyai for the organization. Moyai then, with that sign-in:

1. creates a single-tenant Entra app for the bot, a client secret and its service principal (Microsoft Graph);
2. registers a free (F0) Azure Bot in a `moyai` resource group, with the messaging endpoint `https://<moyai>/hooks/teams/messages`, and turns on its Microsoft Teams channel (Azure Resource Manager). If the admin has more than one Azure subscription, Moyai asks which to use;
3. adds the Moyai app to the organization's Teams app catalog;
4. checks the bot with Microsoft, stores its credentials encrypted, and starts answering without a restart.

It ends with **Open in Teams**. The admin needs to be able to consent for the organization and create app registrations (Global Administrator, or Cloud Application Administrator with Teams Administrator), and Contributor on an Azure subscription. Without Teams admin rights, the bot is still connected and Moyai offers the app package to upload instead. If a step fails, Moyai removes what it created and saves nothing. Tenants whose Conditional Access blocks the device code flow need the manual setup below.

Sign-in uses BerriAI's multi-tenant public client app, because each self-hosted Moyai has its own URL and can't have a redirect URI registered for it. A deployment can use its own app instead with `MOYAI_TEAMS_SETUP_CLIENT_ID`. That app needs:

- Supported account types: **Accounts in any organizational directory (multitenant)**.
- Authentication → **Allow public client flows: Yes** (device code flow). No redirect URI or client secret.
- API permissions, all **delegated**: Microsoft Graph `Application.ReadWrite.All`, `AppCatalog.ReadWrite.All`, `offline_access`; Azure Service Management `user_impersonation`. Each customer's admin consents to them during sign-in.

**Use an existing Azure Bot.** Under **Advanced**, an admin can instead create a single-tenant Azure Bot with the Microsoft Teams channel, copy the messaging endpoint into it, and enter the Microsoft app ID, tenant ID and client secret value. Choose **App package** to download the Teams app and upload it as a custom app.

Enter a new secret for the same app and tenant to rotate it. Changing the app or tenant ID means everyone links again. Instead of the in-app setup, a deployment can set `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD`, and optionally `TEAMS_TENANT_ID` and `TEAMS_ALLOWED_TENANTS` on the server; settings saved in Moyai take precedence.

In Teams, mention Moyai in a channel or chat, or DM it. Moyai replies in the same chat or reply chain. Send `link` to the bot in a DM to get a private code, then open **Settings → Connections → Your accounts → Microsoft Teams** in Moyai and paste it. Send `unlink` to remove it. If your Moyai sign-in lapses, the bot sends a button that signs you back in. Approval requests link back to Moyai.

## Accounts, roles, and single sign-on

See [Connect Okta](docs/connect-okta.md) for single sign-on and [Add users and teams](docs/users-and-teams.md).

Set `MOYAI_AUTH_MODE=accounts`, `MOYAI_PUBLIC_URL`, a random `MOYAI_SESSION_SECRET` of at least 32 characters, and `DATABASE_URL`. Everything else is configured in the app.

```sh
MOYAI_AUTH_MODE=accounts
```

On a new install, the first visitor sees **Set up Moyai** and creates the platform admin with an email and password. The setup screen closes once an admin exists. The admin then opens **Settings**.

**Settings → AI Gateway** connects LiteLLM. With **Service account token**, everyone uses the gateway permissions of the token, which Moyai stores encrypted in PostgreSQL. With **Token exchange**, Moyai forwards each SSO user's IdP-issued JWT directly to LiteLLM and renews it with the IdP's refresh token. Configure single sign-on before using this method. **Test connection** lists models with the selected credential; for token exchange, save the settings and sign in with SSO before testing. Changing the gateway URL or authentication method requires SSO users to sign in again. Existing `LITELLM_API_URL` and `LITELLM_API_KEY` values seed legacy connections; they do not override settings saved in the UI.

**Settings → Single sign-on** connects an OIDC identity provider such as Okta. Create an OIDC app with the redirect URI shown on the page (`/auth/oidc/callback`), then enter the issuer URL, client ID, and client secret. Moyai checks the issuer's discovery document before saving and stores the client secret encrypted in PostgreSQL. From then on, anyone who opens Moyai goes straight to the identity provider. The password form stays at `/?local` for admins. Moyai uses Authorization Code with S256 PKCE and `nonce`, and verifies ID tokens against `jwks_uri`. Configure your identity provider to include the team claim (default `groups`) in the ID token with the LiteLLM team ID. If discovery advertises a scope with the same name as the claim, Moyai requests it automatically.

**Settings → Users** lists everyone who can sign in. People who sign in with SSO for the first time join as members of the team in their claim. Admins can add password accounts, change roles, reset passwords, and disable or remove people. Moyai always keeps at least one active admin. Every user can see their team and its members under **Settings → Members**, and **Settings → Roles & permissions** lists what admins and members can do.

**Settings → Telemetry** controls anonymous usage telemetry, which is on by default. Once a day, starting 24 hours after install, Moyai sends one event with counts of AI gateway, MCP gateway and skills usage. It sends no personal data and no prompts. See [packages/server/src/telemetry/README.md](packages/server/src/telemetry/README.md) for the exact payload.

Roles come only from Moyai's user directory, in every sign-in mode. In `litellm` and `proxy` modes, new people also join as members, and the first person to complete setup becomes the admin.

In Helm, set `auth.mode=accounts`, `auth.sessionSecretExistingSecret`, `database.existingSecret`, and optionally `gateway.apiBase`.

To start with single sign-on already connected, also set `auth.sso.issuer`, `auth.sso.clientId`, and `auth.sso.clientSecretExistingSecret` (key `auth.sso.clientSecretKey`, default `MOYAI_SSO_CLIENT_SECRET`), plus `auth.sso.scopes`, `auth.sso.teamClaim`, or `auth.sso.audience` when they differ from the defaults. Moyai applies these values on startup whenever they change, so edits made in Settings, including turning single sign-on off, stand until the Helm values change. If the issuer's discovery document can't be read, or the values switch to another issuer while no admin signs in with a password, Moyai logs a warning and doesn't save them. There is no setup screen. When no admin exists, the first person to sign in becomes the admin. Someone signing in for the first time with a verified email (`email_verified`) that belongs to an admin's password account also joins as an admin, and everyone who already has an account keeps their role.

## GitHub organization access

A Moyai administrator can connect an existing GitHub App from **Settings → Connections → Workspace apps → Git providers → GitHub** and approve repositories in GitHub. Users then link their GitHub accounts so their harnesses can discover the repositories they can access. See [Connect GitHub](docs/connect-github.md).

## Workload identity (OIDC)

Enabled in **Settings → Cloud access** (or with `MOYAI_WORKLOAD_IDENTITY=true`), the Moyai server becomes an OIDC issuer and every active turn can mint short-lived identity tokens with the `moyai-oidc` CLI on the sandbox PATH. Admins add cloud targets — AWS IAM roles, GCP service accounts, Vault roles — in the same Settings page, and sessions are told about them automatically each turn: no static cloud credentials in sandboxes, no hand-written access prompts, and audit logs that name the session and its owner. See [Workload identity](docs/workload-identity.md).

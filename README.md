# Moyai v2

Self-hosted orchestration layer for coding agents (Claude Code, Codex, Hermes, and custom ACP harnesses) running inside isolated sandboxes on Kubernetes.

## Architecture

```
packages/
  shared/   # Zod schemas, ACP/runner protocol, harness & blueprint catalogs
  runner/   # In-sandbox TypeScript ACP v1 runner, activity probe, workspace checkpointing
  server/   # Fastify API, Temporal session worker, Drizzle/Postgres, OpenSandbox SDK, LiteLLM, OTel
  web/      # Preserved Moyai React 19 / Vite / Tailwind / shadcn UI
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
npm run dev       # Control plane + built UI on http://127.0.0.1:8787
npm run dev:web   # Vite dev server with /api proxy on http://127.0.0.1:5173
```

For single-process development, `MOYAI_TEMPORAL_ENABLED=false npm run dev` runs turns in process and uses memory when `DATABASE_URL` is unset. In this mode a server restart can strand a turn.

### Kubernetes with bundled Temporal

Helm installs Temporal by default. Before installing or upgrading, create the `moyai` Kubernetes namespace and provision the databases and Secrets below. PostgreSQL, Aurora and RDS can host all three databases on the same instance. Give each database owner permission to create and update tables.

| Database | Kubernetes Secret in `moyai` | Setup |
| --- | --- | --- |
| Moyai application database | `moyai-db` with `DATABASE_URL` | Moyai creates its application tables on startup. |
| `moyai_temporal` and `moyai_temporal_visibility` | `moyai-temporal-db` with `password` | The official Temporal chart initializes and updates both schemas before install and upgrade. |

The bundled services use `postgresql:5432` and the `temporal` role by default. For RDS, save the following as `values.yaml` with your endpoint and role. This example mounts an RDS CA bundle from the `db-ca` ConfigMap, key `ca.crt`, for both the schema Job and the servers.

```yaml
nodeSelector:
  pool: agents
podLabels:
  team: platform
temporal:
  sql:
    connectAddr: db.example.com:5432
    user: temporal
    tls:
      enabled: true
      enableHostVerification: true
      serverName: db.example.com
      caFile: /etc/postgres/ca.crt
  server:
    additionalVolumes: &volumes
      - name: db-ca
        configMap: {name: db-ca}
    additionalVolumeMounts: &mounts
      - name: db-ca
        mountPath: /etc/postgres
        readOnly: true
  admintools:
    additionalVolumes: *volumes
    additionalVolumeMounts: *mounts
```

```bash
helm repo add temporal https://go.temporal.io/helm-charts
helm dependency build charts/moyai
helm upgrade --install moyai charts/moyai --namespace moyai -f values.yaml --wait --wait-for-jobs
```

`temporal.sql` supplies shared connection settings. Override individual fields under `temporal.server.config.persistence.datastores.{default,visibility}.sql`, including `databaseName`, `existingSecret` and `secretKey`. The defaults use `createDatabase: false` and `manageSchema: true`. Helm runs the namespace Job alongside the services. Moyai waits for `temporal.namespace` before starting its worker. `nodeSelector` and `podLabels` apply to Moyai, the bundled servers and both setup Jobs.

### Kubernetes with an existing Temporal service

Use the same Helm commands with these values and a pre-existing Temporal namespace. This deploys only Moyai and its worker. The external service operator manages Temporal schemas and placement.

```yaml
database:
  existingSecret: team-moyai-db # DATABASE_URL
temporal:
  bundled: false
  address: temporal-frontend.platform.svc.cluster.local:7233
  namespace: team
  taskQueue: team-moyai-sessions
```

When upgrading a release that already uses an external frontend, set `temporal.bundled=false` alongside the existing address. Switching a running release from bundled to external removes its bundled resources. Drain active work and plan the transfer of workflow state before switching.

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
Omitted fields inherit the blueprint defaults of `500m` and `1Gi` for `portable-default`,
or `2` and `4Gi` for `fast-sandbox-kvm`. After the rollout, check `cpuLimit` and `memoryLimit`
with `GET /api/blueprints`. Existing sandboxes pick up the new size on their next allocation.

The chart's top-level `resources` sets the Moyai server size. If you use
`opensandbox.staticEndpoints`, set resources on the runner Pods directly.

### Recover turns after a worker restart

Deploy matching server and runner images. Each Moyai Pod runs the API and a Temporal worker together, sharing `nodeSelector` and `podLabels`. The worker uses plaintext gRPC, so use a trusted network. On upgrade, drain any turns started in process before switching all replicas together. Startup requires PostgreSQL and a reachable Temporal service.

Helm defaults `temporal.enabled` to `true`, the database Secret to `<moyai fullname>-db`, and the queue to `<release namespace>-<moyai fullname>-sessions`. Use a dedicated queue for each deployment and share it across replicas. For a single-process development install, set `temporal.enabled=false` to skip the worker and the default Secret reference.

Outside Helm, `MOYAI_TEMPORAL_ADDRESS` defaults to `127.0.0.1:7233` and `MOYAI_TEMPORAL_TASK_QUEUE` to `moyai-sessions`. Both setups default `MOYAI_TEMPORAL_NAMESPACE` to `default`.

Moyai commits each run, user message and pending command together. The relay signals one workflow per session. Turns execute in order and approval and interrupt signals can reach the current turn. Temporal receives command identifiers and the action kind. The worker loads credentials at dispatch and reads output from the runner. API replicas serve the committed Postgres event log over SSE. Use shared checkpoint storage and the same session secret across replicas.

After a worker exits, a replacement reconnects to the same sandbox and reads from the last committed event. The runner retains up to 8 MiB of the current or most recent turn. If the runner or cursor is gone, Moyai reports an uncertain outcome. Check the workspace and external actions before submitting a new turn. A portable checkpoint restores files and native conversation state on a later allocation. It cannot restore an interrupted process. The local checkpoint relay accepts archives up to 64 MiB. Use S3 for larger workspaces.

OpenSandbox renews active leases every minute, including during permission waits. The idle reaper uses the blueprint timeout after activity stops. Warm pool counts reflect the local SDK pool on the responding replica. Each replica manages its own warm pool.

For deployments using a shared Gateway API key, set `gateway.mcp: true` (`MOYAI_GATEWAY_MCP=true`) to offer LiteLLM's `/mcp` endpoint to harnesses that advertise HTTP MCP. With LiteLLM sign-in, Moyai grants MCP access per turn as described below. Moyai's approval button selects an offered one-time permission. The runner cancels requests that offer only persistent access.

## Sign in with LiteLLM Gateway

Set the authentication mode and the public URL of your LiteLLM gateway. Users sign in, choose a team, and use that team's models and MCP tools without creating a virtual key.

```sh
MOYAI_AUTH_MODE=litellm
LITELLM_API_URL=https://gateway.example.com
```

`LITELLM_API_URL` is required in this mode. Moyai accepts the gateway URL with or without `/v1` and uses it for sign-in, inference and MCP. The gateway must publish `/.well-known/litellm-cli-auth` and support hosted sign-in. Moyai registers automatically or accepts an existing `MOYAI_GATEWAY_LOGIN_REGISTRATION` for the same gateway and callback.

Open **Integrations → Connections** to see the MCP servers LiteLLM lists for your team. After changing access in LiteLLM, click **Refresh** in Moyai.

In new and resumed interactive chats, ACP v1 adapters that support HTTP MCP receive one server named `litellm`. Moyai relays tool discovery and calls to the gateway's `/mcp` endpoint with the signed-in user's team permissions. The adapter decides when to ask for approval, and Moyai displays those requests in chat. Only interactive, non-bot turns receive an MCP credential.

Set `MOYAI_PUBLIC_URL` to Moyai's HTTPS origin, reachable from browsers and runners. Connect this URL in the LiteLLM dashboard (`moyai_url`). The callback is `/auth/litellm/callback`. Supply a random `MOYAI_SESSION_SECRET` of at least 32 characters, identical across replicas. Use a shared `DATABASE_URL` for persistent encrypted grants. In-memory mode keeps sign-ins for the lifetime of one process.

In Helm, set `auth.mode` to `litellm` and `gateway.apiBase` to the gateway URL. Use `publicUrl`, `auth.sessionSecretExistingSecret` (key `MOYAI_SESSION_SECRET`) and `database.existingSecret` for the deployment settings. Choose a `gateway.defaultModel` available to the teams running automations.

Moyai uses authorization code with S256 PKCE and signs hosted requests with a per-login DPoP key. Runners receive a credential for the active run and selected model, valid for up to one hour. Each team has separate Moyai sessions and automations. Signing out ends the grant immediately in Moyai and requests revocation in LiteLLM. Sign in again after seven days or when LiteLLM rejects renewal. HTTP loopback callbacks are for local development and can receive LiteLLM's CLI bearer grant.

## Slack workspace bot

Use the Moyai server image with LiteLLM sign-in and PostgreSQL. A Gateway admin can open **Admin → Workspace Integrations → Connect Slack** to create a prefilled app or check an existing Slack manifest. Manifest review runs in the browser. Save the suggested settings in Slack and reinstall the app if scopes changed. Switching an existing app to Socket Mode reroutes events and interactions away from its HTTP endpoints, including `/hooks/slack` automations.

Enter the installed bot token and an app-level token with `connections:write` from the same Slack app. **Test & Connect** checks the credentials with Slack and starts AgentChat. **Manage** replaces the tokens. **Disconnect** removes the encrypted credentials and ends delivery.

Send `link` in a DM to the bot, then paste the five-minute code into **Integrations → Link Slack**. Mentions and DMs run as your linked Moyai user and team. Mention the bot again in the same thread to continue. You can opt in to Gateway MCP tools for DMs and review approvals in Moyai. Send `unlink` in a DM to remove the link. Link again after signing in with a new Gateway session.

## GitHub organization access

An organization owner can grant Moyai access to selected GitHub repositories through a GitHub App. Agents discover the approved repositories automatically. See [GitHub organization setup](docs/github-access.md) for permissions, deployment configuration, and verification.

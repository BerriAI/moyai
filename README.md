# Moyai v2

Self-hosted orchestration layer for coding agents (Claude Code, Codex, Hermes, and custom ACP harnesses) running inside isolated sandboxes on Kubernetes.

## Architecture

```
packages/
  shared/   # Zod schemas, ACP/runner protocol, harness & blueprint catalogs
  runner/   # In-sandbox TypeScript ACP v1 runner, activity probe, workspace checkpointing
  server/   # Fastify + Drizzle/Postgres control plane, OpenSandbox SDK, LiteLLM attribution, OTel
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

Run locally (in-memory store if `DATABASE_URL` is unset):

```bash
npm run dev       # Control plane + built UI on http://127.0.0.1:8787
npm run dev:web   # Vite dev server with /api proxy on http://127.0.0.1:5173
```

Deploy to Kubernetes with Helm:

```bash
helm upgrade --install moyai charts/moyai --namespace moyai --create-namespace
```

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

## Sign in with LiteLLM Gateway

Set `MOYAI_AUTH_MODE=litellm` to let users sign in and choose a team in LiteLLM. Moyai uses that grant for the model picker, MCP server list and model calls. LiteLLM enforces the user and team's access and budgets. `LITELLM_API_KEY` can be omitted. The v1 flag `MOYAI_GATEWAY_LOGIN=true` also enables this mode.

1. Set `MOYAI_PUBLIC_URL` to Moyai's HTTPS origin, reachable from browsers and runners. Connect this URL in the LiteLLM dashboard (`moyai_url`). The callback is `/auth/litellm/callback`.
2. Set `LITELLM_API_BASE` to the public LiteLLM URL including `/v1`. The gateway must publish `/.well-known/litellm-cli-auth` and support hosted sign-in. Moyai registers automatically or accepts an existing `MOYAI_GATEWAY_LOGIN_REGISTRATION` for the same gateway and callback.
3. Supply a random `MOYAI_SESSION_SECRET` of at least 32 characters, identical across replicas. Use a shared `DATABASE_URL` for persistent encrypted grants. In-memory mode keeps sign-ins for the lifetime of one process.

In Helm, use `auth.mode: litellm`, `publicUrl`, `gateway.apiBase`, `auth.sessionSecretExistingSecret` (key `MOYAI_SESSION_SECRET`) and `database.existingSecret`. Choose a `gateway.defaultModel` available to the teams running automations.

Moyai uses authorization code with S256 PKCE and signs hosted requests with a per-login DPoP key. Runners receive a credential for the active run and selected model, valid for up to one hour. Each team has separate Moyai sessions and automations. Signing out ends the grant immediately in Moyai and requests revocation in LiteLLM. Sign in again after seven days or when LiteLLM rejects renewal. HTTP loopback callbacks are for local development and can receive LiteLLM's CLI bearer grant.

## GitHub organization access

An organization owner can grant Moyai access to selected GitHub repositories through a GitHub App. Agents discover the approved repositories automatically. See [GitHub organization setup](docs/github-access.md) for permissions, deployment configuration, and verification.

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

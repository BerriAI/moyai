# Moyai

Self-hosted orchestration layer for coding agents (Claude Code, Codex, Hermes, and custom ACP harnesses) running inside isolated sandboxes on Kubernetes.

**Installing Moyai?** [Deploy and connect Moyai](docs/deploy-and-connect.md) with Helm, Okta, LiteLLM, GitHub, and Slack. The guide also covers adding users and teams.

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
npm run dev       # Control plane + built UI on http://127.0.0.1:8787
npm run dev:web   # Vite dev server with /api proxy on http://127.0.0.1:5173
```

For single-process development, `MOYAI_TEMPORAL_ENABLED=false npm run dev` runs turns in process and uses memory when `DATABASE_URL` is unset. In this mode a server restart can strand a turn.

### Computer

In a Codex or Claude Code chat, use **Computer** to watch the sandbox desktop, take control, and return it to the agent. [Try a handoff or test the runner image](docs/computer.md).

### Skills and connectors

Sign in with a linked LiteLLM account. Open **Skills** in the sidebar and select **Add skill** to see how to register a skill in LiteLLM Skills Hub. A LiteLLM proxy admin reviews submissions from internal users. After publication, select **Refresh** in Moyai.

Select a skill to preview it, then choose **Use in chat**. You can also type `/` to pick a skill or `@` to mention a connector. Check that its name appears in blue before sending.

In a regular chat, Claude Code and Codex can search for a relevant skill even if you don’t name it. A selected skill applies to that message. If a skill is missing, check access for the current LiteLLM team and confirm that the skill has a downloadable `SKILL.md`.

OpenSandbox sets `MOYAI_PUBLIC_URL` on new runners automatically. For a static runner, set it to the same HTTPS address as the Moyai server and restart the runner. It must be able to reach Moyai at that address.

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

An ACP adapter with HTTP MCP support exposes these tools to the agent. Memory is agent-driven. For example, add “Recall relevant decisions from Hindsight before starting work. Retain confirmed decisions and final outcomes. Omit secrets.” to the bot's instructions. Hindsight indexes retained content asynchronously.

### Kubernetes

Follow the [Helm deployment guide](docs/deploy-and-connect.md#1-deploy-moyai-with-helm) for installation. For single-process development installs without Temporal, leave `temporal.address` empty.

The chart defaults to one server replica. Its PodDisruptionBudget blocks voluntary eviction of that replica, so a node drain must wait rather than take Moyai offline. The budget does not protect against a node failure or forced termination.

For a drainable installation, set `replicaCount: 2` with shared PostgreSQL, external Temporal, shared S3 checkpoint storage and the same session signing secret across replicas. Use OpenSandbox rather than the process-local static endpoint pool. The scheduler requires space on two eligible nodes and prefers separate zones; check that both replicas are Ready on different nodes before draining either node.

The chart uses one Moyai image for the server and for OpenSandbox runners. The Deployment starts `node /app/packages/server/dist/index.js`; OpenSandbox starts `node /app/packages/runner/dist/index.js`. By default, the runner follows the server's `image.repository` and `image.tag`. Set `opensandbox.sandboxImage` only if you need a custom sandbox image. If you manage static runner Pods yourself, use the same image with the runner command and set `HOME=/workspace`.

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

Each Moyai server Pod runs the API and a Temporal worker together, sharing `nodeSelector` and `podLabels`. The worker uses plaintext gRPC, so use a trusted network. On upgrade, drain any turns started in process before switching all replicas together. Startup requires PostgreSQL and a reachable Temporal service.

When `temporal.address` is set in Helm, the task queue defaults to `<release namespace>-<moyai fullname>-sessions`. Use a dedicated queue for each deployment and share it across replicas. Leaving `temporal.address` empty disables the Temporal worker for single-process development installs.

Outside Helm, `MOYAI_TEMPORAL_ADDRESS` defaults to `127.0.0.1:7233` and `MOYAI_TEMPORAL_TASK_QUEUE` to `moyai-sessions`. Both setups default `MOYAI_TEMPORAL_NAMESPACE` to `default`.

Moyai commits each run, user message and pending command together. The relay signals one workflow per session. Turns execute in order and approval and interrupt signals can reach the current turn. Temporal receives command identifiers and the action kind. The worker loads credentials at dispatch and reads output from the runner. API replicas serve the committed Postgres event log over SSE. Use shared checkpoint storage and the same session secret across replicas.

After a worker exits, a replacement reconnects to the same sandbox and reads from the last committed event. The runner retains up to 8 MiB of the current or most recent turn. If the runner or cursor is gone, Moyai reports an uncertain outcome. Check the workspace and external actions before submitting a new turn. A portable checkpoint restores files and native conversation state on a later allocation. It cannot restore an interrupted process. The local checkpoint relay accepts archives up to 64 MiB. Use S3 for larger workspaces.

OpenSandbox renews active leases every minute, including during permission waits. The idle reaper uses the blueprint timeout after activity stops. Warm pool counts reflect the local SDK pool on the responding replica. Each replica manages its own warm pool.

Moyai's approval button selects an offered one-time permission. The runner cancels requests that offer only persistent access.

## Sign in with LiteLLM Gateway

To let users sign in through LiteLLM instead of using Moyai accounts and Okta, set `auth.mode=litellm` and point `gateway.apiBase` at a gateway that supports hosted sign-in and publishes `/.well-known/litellm-cli-auth`. Connect Moyai's public HTTPS URL in the LiteLLM dashboard (`moyai_url`). The callback is `/auth/litellm/callback`. Users choose a team during sign-in and use its models and MCP tools without a virtual key.

Outside Helm, set `MOYAI_AUTH_MODE=litellm`, `LITELLM_API_URL`, `MOYAI_PUBLIC_URL`, `MOYAI_SESSION_SECRET`, and `DATABASE_URL`. Moyai accepts the gateway URL with or without `/v1`. It registers automatically or accepts an existing `MOYAI_GATEWAY_LOGIN_REGISTRATION` for the same gateway and callback. In-memory mode keeps sign-ins for the lifetime of one process.

Moyai uses authorization code with S256 PKCE and signs hosted requests with a per-login DPoP key. Runners receive a credential for the active run and selected model, valid for up to one hour. Each team has separate Moyai sessions and automations. Signing out ends the grant immediately in Moyai and requests revocation in LiteLLM. Sign in again after seven days or when LiteLLM rejects renewal. HTTP loopback callbacks are for local development and can receive LiteLLM's CLI bearer grant.

## Slack workspace bot

Open **Settings → Slack → Connect Slack** and follow [Connect Slack](docs/deploy-and-connect.md#5-connect-slack) to install and test the workspace bot.

Moyai verifies incoming Slack events and stores the app credentials and OAuth tokens encrypted in PostgreSQL. **Disconnect** removes the stored installation and stops delivery.

Moyai shows Slack's native working indicator in the thread while preparing and running a reply. It uses the existing `chat:write` bot scope and does not require the assistant split view.

Invite the bot to a channel and @mention it. If you haven't linked your account, Moyai sends you a private Slack reply with a link. Open it, sign in if prompted, confirm the Slack user and workspace, then @mention the bot again to start a session. You can also send `link` in a DM to the bot and paste the five-minute code into **Integrations → Link Slack**. Moyai replies in the same thread, and the linked account that started the session can continue by replying without another mention. Existing apps need `message.channels` and `message.groups` events and the corresponding `channels:history` and `groups:history` bot scopes; see **Manage** for the app settings, then reinstall in Slack. When LiteLLM sign-in is enabled, the DM code flow also lets you opt in to personal Gateway MCP tools in DMs. Review approvals in Moyai. Send `unlink` in a DM to remove the link.

If a mention starts a session in an existing thread, Moyai includes a bounded excerpt of earlier thread messages in the first prompt. If Slack does not let the bot read the thread, Moyai starts with the mention alone.

For deployment operators: the Slack callback needs Moyai's public HTTPS URL, and Slack must be able to POST to `/hooks/slack/events` without interactive proxy authentication. PostgreSQL and a persistent `MOYAI_SESSION_SECRET` are required for encrypted storage. To supply an app ahead of time, optionally set `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, and `SLACK_SIGNING_SECRET` on the server. No Slack environment variables are needed when setting up an app in Moyai.

## Accounts, roles, and single sign-on

See [Deploy and connect Moyai](docs/deploy-and-connect.md) for Helm installation, Okta single sign-on, and adding users and teams.

Set `MOYAI_AUTH_MODE=accounts`, `MOYAI_PUBLIC_URL`, a random `MOYAI_SESSION_SECRET` of at least 32 characters, and `DATABASE_URL`. Everything else is configured in the app.

```sh
MOYAI_AUTH_MODE=accounts
LITELLM_API_URL=https://gateway.example.com   # Optional: forward each SSO user's JWT to LiteLLM
```

On a new install, the first visitor sees **Set up Moyai** and creates the platform admin with an email and password. The setup screen closes once an admin exists. The admin then opens **Settings**.

**Settings → Single sign-on** connects an OIDC identity provider such as Okta. Create an OIDC app with the redirect URI shown on the page (`/auth/oidc/callback`), then enter the issuer URL, client ID, and client secret. Moyai checks the issuer's discovery document before saving and stores the client secret encrypted in PostgreSQL. From then on, anyone who opens Moyai goes straight to the identity provider. The password form stays at `/?local` for admins. Moyai uses Authorization Code with S256 PKCE and `nonce`, and verifies ID tokens against `jwks_uri`. The team claim (default `groups`) holds the LiteLLM team ID. When `LITELLM_API_URL` is set, Moyai forwards the user's IdP-issued JWT directly to LiteLLM through `/api/internal/gateway/*` and renews it with the OIDC `refresh_token`.

**Settings → Users** lists everyone who can sign in. People who sign in with SSO for the first time join as members of the team in their claim. Admins can add password accounts, change roles, reset passwords, and disable or remove people. Moyai always keeps at least one active admin. Every user can see their team and its members under **Settings → Members**, and **Settings → Roles & permissions** lists what admins and members can do. Password accounts have no IdP token, so their model and MCP calls use `LITELLM_API_KEY` when it is set.

Roles come only from Moyai's user directory, in every sign-in mode. In `litellm` and `proxy` modes, new people also join as members, and the first person to complete setup becomes the admin.

In Helm, set `auth.mode=accounts`, `auth.sessionSecretExistingSecret`, `database.existingSecret`, and optionally `gateway.apiBase`.

To start with single sign-on already connected, also set `auth.sso.issuer`, `auth.sso.clientId`, and `auth.sso.clientSecretExistingSecret` (key `auth.sso.clientSecretKey`, default `MOYAI_SSO_CLIENT_SECRET`), plus `auth.sso.scopes`, `auth.sso.teamClaim`, or `auth.sso.audience` when they differ from the defaults. Moyai applies these values on startup whenever they change, so edits made in Settings, including turning single sign-on off, stand until the Helm values change. If the issuer's discovery document can't be read, or the values switch to another issuer while no admin signs in with a password, Moyai logs a warning and doesn't save them. There is no setup screen. When no admin exists, the first person to sign in becomes the admin. Someone signing in for the first time with a verified email (`email_verified`) that belongs to an admin's password account also joins as an admin, and everyone who already has an account keeps their role.

## GitHub organization access

A Moyai administrator can connect an existing GitHub App from **Settings > Organization > GitHub** and approve repositories in GitHub. Users then link their GitHub accounts so their agents can discover the repositories they can access. See [Connect GitHub](docs/github-access.md).

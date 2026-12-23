<p align="center">
  <img src="docs/assets/moyai-banner.png" alt="Moyai" width="560">
</p>

<p align="center">
  <b>Self-hosted cloud coding agents on your Kubernetes.</b><br>
  Run Claude Code, Codex, Hermes, OpenCode, Pi, GitHub Copilot, or a custom ACP harness in isolated sandboxes — from the web, Slack, Teams, or automations.
</p>

<p align="center">
  <a href="https://github.com/BerriAI/moyai/actions/workflows/ci.yml"><img src="https://github.com/BerriAI/moyai/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="docs/deploy.md"><img src="https://img.shields.io/badge/deploy-Kubernetes-326CE5?logo=kubernetes&logoColor=white" alt="Deploy on Kubernetes"></a>
</p>

---

Moyai is a thin orchestration layer for coding agents. The model and its harness do the heavy lifting; Moyai adds only what they cannot do for themselves: an isolated sandbox, credentials and permissions, and recovery when something dies. Read the [vision](VISION.md).

## Features

- **Bring your harness** — Claude Code, Codex, Hermes, OpenCode, Pi, GitHub Copilot, or any ACP v1 adapter, switchable per session.
- **Isolated sandboxes** — warm Kubernetes Pod pools (any EKS/GKE/AKS cluster) or Firecracker microVMs, with workspace checkpointing.
- **Work from anywhere** — web app, [macOS desktop app](docs/desktop.md), [Slack and Microsoft Teams](docs/chat-apps.md), webhooks, bots, and scheduled automations.
- **100+ models** — sessions authenticate through [LiteLLM](docs/connect-litellm.md); every model call carries user, team, session, and trace attribution.
- **Durable turns** — runs execute in the background via Temporal, survive browser disconnects and worker restarts, and replay over SSE.
- **Enterprise access** — [Okta](docs/connect-okta.md) / [Entra ID](docs/connect-entra.md) SSO, [GitHub](docs/connect-github.md) and [GitLab](docs/connect-gitlab.md) org access, and [workload identity (OIDC)](docs/workload-identity.md) instead of static cloud credentials.
- **Watch and take over** — [Computer](docs/computer.md) streams the sandbox desktop so you can take control and hand it back.

## Quick start

Deploy to Kubernetes with one script — see the [deployment guide](docs/deploy.md) — then connect [LiteLLM](docs/connect-litellm.md), [GitHub](docs/connect-github.md) or [GitLab](docs/connect-gitlab.md), [Slack](docs/connect-slack.md), and [add users and teams](docs/users-and-teams.md).

### Local development

Requires Node.js, PostgreSQL, and (by default) a [Temporal dev server](https://docs.temporal.io/cli) running via `temporal server start-dev`:

```bash
npm ci
export DATABASE_URL=postgresql://localhost:5432/moyai
export MOYAI_CHECKPOINT_STORAGE=local
npm run dev       # Control plane + built UI on http://127.0.0.1:8787
npm run dev:web   # Vite dev server with /api proxy on http://127.0.0.1:5173
```

For single-process development, `MOYAI_CHECKPOINT_STORAGE=local MOYAI_TEMPORAL_ENABLED=false npm run dev` runs turns in process and uses memory when `DATABASE_URL` is unset. In this mode a server restart can strand a turn.

## Documentation

| Topic | Guides |
| --- | --- |
| **Install** | [Deploy on Kubernetes](docs/deploy.md) · [Operations](docs/operations.md) (scaling, sizing, checkpoints, recovery) |
| **Connect** | [LiteLLM](docs/connect-litellm.md) · [GitHub](docs/connect-github.md) · [GitLab](docs/connect-gitlab.md) · [Slack](docs/connect-slack.md) · [Okta](docs/connect-okta.md) · [Entra ID](docs/connect-entra.md) |
| **Auth & access** | [Authentication modes, SSO, roles](docs/auth.md) · [Users and teams](docs/users-and-teams.md) · [Custom roles](docs/custom-roles.md) · [Workload identity](docs/workload-identity.md) · [Credential broker](docs/credential-broker.md) |
| **Use** | [Skills, sessions, bots & automations](docs/using-moyai.md) · [Slack & Teams](docs/chat-apps.md) · [Computer](docs/computer.md) · [Desktop app](docs/desktop.md) · [Voice](docs/voice.md) |
| **Extend** | [Sandbox plugins](docs/sandbox-plugins.md) · [A2A](docs/a2a.md) · [Vision](VISION.md) |

## Architecture

```
packages/
  shared/   # Zod schemas, ACP/runner protocol, harness & blueprint catalogs
  runner/   # In-sandbox TypeScript ACP v1 runner, activity probe, workspace checkpointing
  server/   # Fastify API, Temporal session worker, Drizzle/Postgres, OpenSandbox SDK, LiteLLM, OTel
  web/      # React 19 / Vite / Tailwind / shadcn UI
charts/
  moyai/    # Portable Kubernetes (default) and Fast Sandbox (Firecracker KVM) Helm chart
```

Core guarantees:

- **Single authoritative writer** — monotonic `writerEpoch` fenced at the runner (`409` on stale writers).
- **Idempotent mutations** — `(sessionId, operationKey)` deduplication for runs and `(provider, deliveryId)` deduplication for webhooks.
- **Disconnect-resilient execution** — runs execute in the background independent of browser tabs; SSE reconnects replay from `afterSeq` / `Last-Event-ID`.
- **Safe idle reaping** — activity probe checks active turns and background processes before release; failed checkpoint persistence retains the sandbox.
- **AI gateway attribution** — every model call carries user, team, session, run, harness, and W3C `traceparent` headers.

## Contributing

Read [VISION.md](VISION.md) before designing a change — when in doubt, do less. Then:

```bash
npm ci --include=dev
npm run typecheck
npm test
npm run build
```

See [AGENTS.md](AGENTS.md) for contributor checks.

## License

[MIT](LICENSE) © Berri AI

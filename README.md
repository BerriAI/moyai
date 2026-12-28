<div align="center">

# <img src="packages/web/src/assets/moyai-mark.png" alt="" height="38" valign="middle" /> Moyai

### Self-hosted coding agents for background work.

Moyai runs coding harnesses (**Claude Code, Codex, Hermes, OpenCode, Pi, GitHub Copilot, and custom ACP harnesses**) inside isolated sandboxes on your own Kubernetes cluster. Start work from the web app, Slack, Teams, webhooks, or automations; Moyai keeps every session durable, attributed, and recoverable.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/BerriAI/moyai/actions/workflows/ci.yml/badge.svg)](https://github.com/BerriAI/moyai/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)](packages)
[![Kubernetes](https://img.shields.io/badge/Deploy-Helm%20%2B%20Kubernetes-326CE5?logo=kubernetes&logoColor=white)](docs/deploy.md)

[Run locally](#run-locally) · [Deploy on Kubernetes](docs/deploy.md) · [macOS desktop app](docs/desktop.md) · [CLI](docs/cli.md) · [Docs](docs)

</div>

## Run locally

For a single-user session, clone this repository and run these commands from the root with Node.js 22 or newer. No Docker, Kubernetes, accounts, or separate gateway deployment are required.

```bash
npm ci --include=dev    # Once, to install and bundle the local app
npm run moyai
```

Open the private `127.0.0.1` link printed in the terminal. Try `$ echo 'console.log(6 * 7)' > answer.js && js answer.js` in the composer. Press Ctrl+C in the terminal to stop the server.

For AI chat, set `OPENAI_API_KEY` in the terminal before starting. The built-in gateway uses `gpt-5.4` by default. Set `MOYAI_LOCAL_MODEL` and `MOYAI_LOCAL_BASE_URL` to use another Chat Completions endpoint with tool support. The key stays on the server. Chat sends prompts, file names and model tool results to that endpoint. Without a key you can still run commands starting with `$ `.

Each tab has its own in-memory `/workspace` with Bash utilities and QuickJS (`js file.js` or `js -e '...'`). Upload a file to work on it and download changes before reloading or closing the tab. The sandbox cannot access your disk, network, Git, Node.js or Python. For native tools, persistent sessions and team features, use the [Kubernetes deployment](docs/deploy.md).

After editing the local web app, run `npm run prepare` and restart. To run the browser tests, set `CHROMIUM_PATH` to your Chromium executable and run `npm run test:e2e`.

## Cloud architecture

```mermaid
flowchart LR
  users([Web · Slack · Teams · Webhooks]) --> moyai[Moyai control plane]
  subgraph cluster[Your Kubernetes cluster]
    moyai --> temporal[Temporal]
    moyai --> opensandbox[OpenSandbox]
    opensandbox --> sandboxes[Sandboxes running<br/>Claude Code, Codex, …]
  end
  moyai --> postgres[(PostgreSQL)]
  moyai --> litellm[LiteLLM gateway]
```

---

## Why Moyai?

- **Any harness, one platform.** Run Claude Code, Codex, Hermes, OpenCode, Pi, GitHub Copilot, or your own ACP adapter, and switch harness or model mid-thread with `!harness` and `!model`.

- **Work where your team works.** Mention Moyai in Slack or Teams, chat on the web, or trigger sessions from webhooks and scheduled automations. Sync a web session into a Slack thread and back.

- **Isolated, durable sandboxes.** Each session gets its own sandbox with shell, git, and workspace checkpoints. Turns run through Temporal in the background: close the tab or lose a server pod, and a replacement worker reconnects to the same sandbox and reads from the last committed event. See [recovery limits](docs/operations.md#recover-turns-after-a-worker-restart).

- **Your models, your credentials.** Sign in through [LiteLLM](docs/connect-litellm.md), Moyai accounts, or [Okta](docs/connect-okta.md) / [Entra ID](docs/connect-entra.md) SSO. Every model call carries user, team, session, and trace attribution. [Workload identity](docs/workload-identity.md) mints short-lived cloud credentials per turn, with no static secrets in sandboxes.

- **Watch and take over.** Use **Computer** to watch the sandbox desktop live, take control, and hand it back to the harness. [Try a handoff](docs/computer.md).

- **Skills, bots, and orchestration.** Share skills through LiteLLM Skills Hub, chat with configured bots, spawn child sessions, and let agents search your past sessions. See [Using Moyai](docs/using-moyai.md).

---

## Kubernetes quick start

To evaluate Moyai, deploy it with Temporal, OpenSandbox, and a bundled PostgreSQL on any Kubernetes cluster with one command. The bundled PostgreSQL has one pod, one volume, and no backups; for production, use [external PostgreSQL](docs/deploy.md#deploy-for-production).

```bash
curl -fsSL https://raw.githubusercontent.com/BerriAI/moyai/main/scripts/install.sh | bash -s -- --with-postgres
```

The script asks before changing the cluster and is safe to re-run for upgrades. Then connect [LiteLLM](docs/connect-litellm.md), [GitHub](docs/connect-github.md) or [GitLab](docs/connect-gitlab.md), [Slack](docs/connect-slack.md), and [add users and teams](docs/users-and-teams.md). Full options are in the [deployment guide](docs/deploy.md); production topics (HA, autoscaling, image pre-pull, checkpoint storage) are in [Operations](docs/operations.md).

<details>
<summary>Local development</summary>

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

</details>

---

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

**Runtime profiles.** *Portable Kubernetes* (default) uses a warm Pod pool via OpenSandbox or namespace-local StatefulSet warm endpoints and works on any standard EKS/GKE/AKS cluster without KVM or privileged host access. *Fast Sandbox* (optional) backs the same control plane with Firecracker microVM slots.

**Core guarantees.**

- **Single authoritative writer**: monotonic `writerEpoch` fenced at the runner (`409` on stale writers).
- **Idempotent mutations**: `(sessionId, operationKey)` deduplication for runs, `(provider, deliveryId)` for webhooks.
- **Disconnect-resilient execution**: runs execute independent of browser tabs; SSE reconnects replay from `afterSeq` / `Last-Event-ID`.
- **Safe idle reaping**: the activity probe checks active turns and background processes before releasing a sandbox.
- **AI gateway attribution**: every model call carries user, team, session, run, harness, and W3C `traceparent` headers.

See [VISION.md](VISION.md) for the design philosophy: let the model and harness do the heavy lifting, add only what they cannot do for themselves.

---

## Documentation

| Topic | Guides |
| --- | --- |
| **Deploy** | [Kubernetes deployment](docs/deploy.md) · [Operations & scaling](docs/operations.md) |
| **Connect** | [LiteLLM](docs/connect-litellm.md) · [GitHub](docs/connect-github.md) · [GitLab](docs/connect-gitlab.md) · [Slack](docs/connect-slack.md) · [Okta](docs/connect-okta.md) · [Entra ID](docs/connect-entra.md) |
| **Sign-in & access** | [Authentication, SSO & GitHub access](docs/authentication.md) · [Users and teams](docs/users-and-teams.md) · [Custom roles](docs/custom-roles.md) · [Workload identity](docs/workload-identity.md) |
| **Use** | [Using Moyai](docs/using-moyai.md) · [Slack & Teams bots](docs/slack-and-teams.md) · [Desktop app](docs/desktop.md) · [CLI](docs/cli.md) · [Computer](docs/computer.md) · [Voice](docs/voice.md) |
| **Extend** | [Sandbox plugins](docs/sandbox-plugins.md) · [A2A](docs/a2a.md) · [Credential broker](docs/credential-broker.md) · [Automation credentials](docs/automation-credentials.md) |

---

## License

[MIT](LICENSE) © Berri AI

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

Run the same web app, harnesses and sessions on your own machine with one command. No Docker, Kubernetes, database, sign-in or separate gateway. You need Node.js 22 or newer and a model key.

```bash
npm ci
export ANTHROPIC_API_KEY=...   # and/or OPENAI_API_KEY
npm run moyai
```

Without a checkout, install a [release](https://github.com/BerriAI/moyai/releases) with one command and run `moyai` from any folder. It needs Node.js 22 or later, npm, curl and tar:

```bash
curl -fsSL https://raw.githubusercontent.com/BerriAI/moyai/main/scripts/install-local.sh | bash -s -- v2026.1230.353
moyai
```

Leave out the tag to install the latest release. The script downloads that release, builds it, which takes a few minutes, and installs it with npm. If you cannot write to npm's global folder it installs under `~/.local` and tells you to add `~/.local/bin` to your `PATH`. Set `MOYAI_INSTALL_PREFIX` to choose the folder. An installed Moyai keeps itself current. Once a day a launch looks for a newer release and builds it in the background, and the next launch runs it. `moyai --upgrade` builds the latest release right away, and `MOYAI_AUTO_UPGRADE=false` stays on the release you installed. To remove it, run the `npm uninstall` command the script prints, which names the folder it installed to, and delete `~/.moyai/upgrade`.

The npm package is not published yet. Once it is, `npx @berriai/moyai` does the same without an install.

The first run asks two questions, picked with the arrow keys, and saves the answers in `~/.moyai/settings.json`: whether models come from the keys above or from an AI gateway you already run, and whether to use Moyai in the browser or in the terminal. Run `npm run moyai -- --setup` (or `moyai --setup` when installed) to change them, or edit the file:

```json
{
  "interface": "browser",
  "gateway": { "baseUrl": "https://litellm.example.com", "signIn": "sso" }
}
```

`interface` is `browser` or `cli`. Leave out `gateway` to use your Anthropic and OpenAI keys. With `"signIn": "sso"` no key is stored: Moyai sends you to the gateway to sign in and uses your own models and tools there. This needs a LiteLLM gateway with hosted sign-in. A sign-in lasts until Moyai stops, so each launch signs in again. Use `"signIn": "key"` with an `"apiKey"` for a gateway key instead. In the browser, open the `127.0.0.1` link it prints. In the terminal, `/browser` opens the web app, and arguments after `--` go to the [CLI](docs/cli.md), for example `npm run moyai -- -p "fix the failing test"`. The first run also builds the app, which takes about a minute. After that it starts in one to two seconds.

- **Harnesses.** Claude Code and Codex come with the checkout. Other harnesses show up when their command is on your `PATH`.
- **Models.** Your keys stay in the launcher. Harnesses get a per-run token for a loopback relay that forwards to Anthropic and OpenAI. A saved gateway, or `LITELLM_API_BASE` and `LITELLM_API_KEY` for one run, replaces the relay.
- **Sandbox.** Each session runs in its own runner process and its own folder under `~/.moyai/sessions`. The folder is the workspace: pausing or restarting never replaces it with an older checkpoint. This is not an isolation boundary: the agent runs as you, with your files, credentials and network. Use the [Kubernetes deployment](docs/deploy.md) when you need isolation.
- **What is left out.** Sign-in, teams, roles, Slack and Teams. You are the only user and the app only answers on `127.0.0.1`.
- **Sessions.** Chats are kept in memory and end when you stop Moyai. Their files stay in `~/.moyai/sessions`. Set `DATABASE_URL` to a PostgreSQL database to keep chats across restarts.

Set `PORT` to change the port (default 8787) and `MOYAI_HOME` to move `~/.moyai`. Run `npm run build` after pulling new code.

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

## Packages

```mermaid
flowchart TB
  subgraph APPS["Moyai: Web, Slack, CLI, desktop and plugins"]
    subgraph DURABLE["@moyai/durable"]
      CORE["@moyai/core"]
    end
  end
```

- **Web, Slack, CLI, desktop and plugins** are how people use Moyai and how features get added. They start work and show the results.
- **`@moyai/durable`** is the server side. It keeps sessions running in sandboxes and makes sure a turn is not lost.
- **`@moyai/core`** runs one agent turn. It launches a harness and talks to the LiteLLM gateway.

Each layer wraps the one inside it and builds only on what is inside it. The layout is part way there: [#2114](https://github.com/BerriAI/moyai/issues/2114) tracks the move, and the "Today" column says what is on `main` now.

| Package | Description | Today |
|---------|-------------|-------|
| **[@moyai/core](packages/core)** | Thin. Runs one agent turn: `run()`, the harness registry, the LiteLLM gateway client and hooks | Has the hook runner, with `before` and `after` hooks, and the gateway client modules. Not on `main` yet: the hook calls in the turn loop ([#2129](https://github.com/BerriAI/moyai/issues/2129), [#2130](https://github.com/BerriAI/moyai/issues/2130)), the harness registry ([#2122](https://github.com/BerriAI/moyai/issues/2122)), the rest of the gateway client ([#2125](https://github.com/BerriAI/moyai/issues/2125)) and `run()` ([#2126](https://github.com/BerriAI/moyai/issues/2126)) |
| **[@moyai/durable](packages/durable)** | The server side: sessions and queue, sandboxes, credentials, recovery, the event log and the plugin host | Empty package. This code still lives in `packages/server` and is moving here ([#2114](https://github.com/BerriAI/moyai/issues/2114)). That includes the plugin host, which is at `packages/server/src/plugins/host.ts` today |
| **[server](packages/server)** | The control plane: Fastify API, Temporal session worker, PostgreSQL store, sandboxes, credentials, Slack, Teams and GitHub | In use. Its durable parts are moving to `@moyai/durable`, and its features are becoming plugins ([#2139](https://github.com/BerriAI/moyai/issues/2139)) |
| **[runner](packages/runner)** | Runs inside each sandbox. Launches the harness over ACP and checkpoints the workspace | In use. The harness switch is moving to the core registry ([#2122](https://github.com/BerriAI/moyai/issues/2122)) |
| **[shared](packages/shared)** | Zod schemas, the runner protocol, and the harness and blueprint catalogs | In use |
| **[web](packages/web)** | The web app: React, Vite, Tailwind | In use. Planned to move to `interfaces/web` ([#2169](https://github.com/BerriAI/moyai/issues/2169)) |
| **[cli](packages/cli)** | `moyai` in a terminal | In use. Planned to move to `interfaces/cli` ([#2169](https://github.com/BerriAI/moyai/issues/2169)) |
| **[desktop](packages/desktop)** | The macOS desktop app | In use. Planned to move to `interfaces/desktop` ([#2169](https://github.com/BerriAI/moyai/issues/2169)) |
| **[plugins](packages/server/src/plugins)** | Features that build on the two packages: Slack, Teams, GitHub, bots, automations, and your own | Plugins live in `packages/server/src/plugins` today. Automations and outcome storage are there, and automations load through the plugin host in `host.ts`. Slack, Teams and GitHub are still in other `packages/server` folders. Loading a plugin from its own repo is not on `main` yet ([#2131](https://github.com/BerriAI/moyai/issues/2131)) |

Only `@moyai/core` and `@moyai/durable` are packages to build on. The rest are listed by folder.

```
packages/
  core/       # @moyai/core (hook runner and gateway client so far)
  durable/    # @moyai/durable (empty, code moving in)
  server/     # control plane, in use today
    src/plugins/   # plugins and the plugin host, for now
  runner/     # runs in the sandbox, launches the harness
  shared/     # schemas, protocol, harness catalog
  web/        # web app
  cli/        # terminal app
  desktop/    # macOS app
charts/
  moyai/      # Helm chart: Portable Kubernetes (default) and Fast Sandbox (Firecracker KVM)
sandboxes/
  starter-template/   # example sandbox plugin
docs/         # guides
e2e/          # tests that launch a built app
scripts/      # install scripts, local launcher, CI checks
```

## Architecture

**Runtime profiles.** *Portable Kubernetes* (default) uses a warm Pod pool via OpenSandbox or namespace-local StatefulSet warm endpoints and works on any standard EKS/GKE/AKS cluster without KVM or privileged host access. *Fast Sandbox* (optional) backs the same control plane with Firecracker microVM slots.

**Core guarantees.**

- **Single authoritative writer**: monotonic `writerEpoch` fenced at the runner (`409` on stale writers).
- **Idempotent mutations**: `(sessionId, operationKey)` deduplication for runs, `(provider, deliveryId)` for webhooks.
- **Disconnect-resilient execution**: runs execute independent of browser tabs; SSE reconnects replay from `afterSeq` / `Last-Event-ID`.
- **Safe idle reaping**: the activity probe checks active turns and background processes before releasing a sandbox.
- **AI gateway attribution**: every model call carries user, team, session, run, harness, and W3C `traceparent` headers.

See [VISION.md](VISION.md) for the design philosophy: let the model and harness do the heavy lifting, add only what they cannot do for themselves.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the target layout: a thin `@moyai/core`, a `@moyai/durable` server, and everything else as an app or plugin. [Packages](#packages) lists what is in the repo today.

---

## Documentation

| Topic | Guides |
| --- | --- |
| **Deploy** | [Kubernetes deployment](docs/deploy.md) · [Operations & scaling](docs/operations.md) |
| **Connect** | [LiteLLM](docs/connect-litellm.md) · [GitHub](docs/connect-github.md) · [GitLab](docs/connect-gitlab.md) · [Slack](docs/connect-slack.md) · [Okta](docs/connect-okta.md) · [Entra ID](docs/connect-entra.md) |
| **Sign-in & access** | [Authentication, SSO & GitHub access](docs/authentication.md) · [Users and teams](docs/users-and-teams.md) · [Custom roles](docs/custom-roles.md) · [Workload identity](docs/workload-identity.md) |
| **Use** | [Using Moyai](docs/using-moyai.md) · [Slack & Teams bots](docs/slack-and-teams.md) · [Desktop app](docs/desktop.md) · [CLI](docs/cli.md) · [Computer](docs/computer.md) · [Talk](docs/talk.md) · [Voice](docs/voice.md) · [Spoken voice](docs/spoken-voice.md) |
| **Extend** | [Sandbox plugins](docs/sandbox-plugins.md) · [Moyai plugins](docs/plugins.md) · [Add your own harness](docs/custom-harness.md) · [Run a turn with `@moyai/core`](docs/core.md) · [Plugin security model](docs/plugin-security.md) · [A2A](docs/a2a.md) · [Use Moyai from Claude (MCP)](docs/mcp.md) · [Credential broker](docs/credential-broker.md) · [Automation credentials](docs/automation-credentials.md) |

---

## License

[MIT](LICENSE) © Berri AI

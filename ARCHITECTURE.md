# Architecture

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

Each layer wraps the one inside it and builds only on what is inside it. This is the layout Moyai is moving to. The details below say what is on `main` today.

## Details

> This describes the target, not the code as it is today. The package and API names below are not all in the repo yet. See [#2114](https://github.com/BerriAI/moyai/issues/2114) for what has landed, and the [README](README.md#architecture) for the packages that exist now.

### Inside each layer

- `@moyai/core` picks a harness, talks to the LiteLLM gateway, streams events and runs hooks. It works on its own, with no server.
- `@moyai/durable` adds sessions and queueing, the sandbox, credentials, crash recovery, the event log and the plugin host.
- Apps and plugins are the web app, the CLI, the desktop app, Slack, Teams, GitHub, bots and automations. They use the public API only.

```mermaid
flowchart TB
  subgraph TOP["Apps, interfaces and plugins"]
    direction TB
    FEAT["Slack, Teams, GitHub,<br/>bots, your plugin"]
    UI["Web, CLI, desktop"]
    FRAME["Third-party UI plugin<br/>sandboxed frame,<br/>separate origin,<br/>no session token<br/>(planned #2138)"]
    UI -. "messages only" .-> FRAME
  end
  subgraph DURABLE["@moyai/durable (server side)"]
    direction LR
    SESS["Sessions and queue"] ~~~ SBX["Sandbox"] ~~~ CRED["Credentials"]
    REC["Recovery"] ~~~ LOG["Event log"] ~~~ HOST["Plugin host<br/>(repo loader planned #2131)"]
  end
  subgraph CORE["@moyai/core (thin, no server needed)"]
    direction LR
    RUN["run()"] ~~~ REG["Harness registry"] ~~~ GW["Gateway client"] ~~~ HOOKS["Hooks (turn and tool<br/>calls planned<br/>#2129, #2130)"]
  end
  HARN["Harnesses<br/>built-ins from<br/>packages/shared/src/harnesses.json"]
  LLM["LiteLLM gateway"]
  TOP -- "imports" --> DURABLE
  TOP -- "imports" --> CORE
  DURABLE -- "imports" --> CORE
  CORE -- "launches" --> HARN
  CORE -- "calls" --> LLM
  HARN -- "model calls" --> LLM
```

How to read it:

- Arrows marked "imports" only point down, never the other way.
- "Planned" marks a part that is not on `main` yet, with its issue number.
- Today `packages/core` holds the hook runner and the gateway client modules, and `packages/durable` is empty. The code for the other boxes still lives in `packages/server`, `packages/runner` and `packages/shared`.
- Plugins live in `packages/server/src/plugins` today. The plugin host there (`host.ts`) loads the automations plugin in the server process. Loading a plugin from its own repo is not on `main` yet ([#2131](https://github.com/BerriAI/moyai/issues/2131)).

### Harnesses and the LiteLLM gateway

- `core` launches a harness and calls the LiteLLM gateway. The harness sends its model calls to the same gateway.
- The built-in harnesses are listed in `packages/shared/src/harnesses.json`.
- Today `packages/runner` launches the harness inside the sandbox. The harness registry in `core` is planned ([#2122](https://github.com/BerriAI/moyai/issues/2122)), and the rest of the gateway client is moving into `core` ([#2125](https://github.com/BerriAI/moyai/issues/2125)).

### Web plugins

Web plugins are secure by default. A third-party UI plugin runs in a sandboxed frame on a separate origin. It gets no session token and no cookies, and it talks to the app by messages only. Running a plugin inside the app as trusted code is an admin opt-in, per plugin. The frame loader is planned ([#2138](https://github.com/BerriAI/moyai/issues/2138)). See the [plugin security model](docs/plugin-security.md).

### One turn

What happens when a user sends one message:

```mermaid
sequenceDiagram
  actor User
  participant App as Web, CLI<br/>or Slack
  participant Durable as @moyai/durable
  participant Core as @moyai/core
  participant Harness
  participant Gateway as LiteLLM<br/>gateway
  User->>App: message
  App->>Durable: start a turn
  Note over Durable: queue the turn
  Note over Durable,Core: before("turn") hooks<br/>(planned #35;2129)
  Durable->>Core: run() (planned #35;2126)
  Core->>Harness: launch
  Harness->>Gateway: model call
  Gateway-->>Harness: response with a tool call
  Harness->>Core: ask to run the tool
  Note over Core: before("tool") hooks<br/>(planned #35;2130)
  Core-->>Harness: allow or deny
  Harness->>Core: tool result
  Note over Core: after("tool") hooks<br/>(planned #35;2130)
  Core-->>Durable: events
  Note over Durable: append to<br/>the event log
  Note over Durable,Core: after("turn") hooks<br/>(planned #35;2129)
  Durable-->>App: reply
  App-->>User: reply
```

The hook runner is in `packages/core`, with `before` hooks that fail closed and `after` hooks that fail open. Not on `main` yet: the turn hooks in the turn loop ([#2129](https://github.com/BerriAI/moyai/issues/2129)) and the tool hooks ([#2130](https://github.com/BerriAI/moyai/issues/2130)). Plugins will register hooks through the plugin host. Today that host only registers triggers. `run()` in `core` is planned too ([#2126](https://github.com/BerriAI/moyai/issues/2126)). Today the same turn runs without hooks: the turn loop in `packages/server` queues it, and `packages/runner` launches the harness in the sandbox.

### Import rules

1. `core` imports nothing else in this repo.
2. `durable` imports `core`.
3. Apps and plugins import `durable` or `core`.
4. Nothing in `core` or `durable` imports an app or a plugin.

CI enforces these: a PR that breaks one fails. The check is `scripts/package-boundaries.mjs`, and `npm test` runs it. That file is the source of truth for exactly which imports each package may use today.

### Where things go

| If it... | It belongs in |
|---|---|
| is needed to run one agent turn anywhere | core |
| keeps a turn safe or stops it being lost | durable |
| could reasonably differ between customers | a plugin |

### Extension points

- Harness: `moyai.harness({ id, launch })`
- Hooks: `moyai.before("turn" | "tool", fn)` and `moyai.after("turn" | "tool", fn)`. Before hooks fail closed. After hooks fail open.
- Credentials: `credentials.hooks.register(name, fn)` on the server's credential broker (`packages/server/src/credentials/hooks.ts`). A credential hook gets the turn's session, run, actor and source, and returns named secrets for that turn. The agent reads each as `MOYAI_SECRET_<NAME>`, and the value is redacted the way a secret the person saved is: from events, the transcript and errors, on a resumed turn too. Hooks run side by side, are asked again every time a request is built, and fail closed without showing their own error text. Slack's workspace grant is the built-in one. A turn in an unpersonalized chat asks no credential hooks.
- UI slots: `session.sidePanel`, `transcript.tool`, `transcript.event`, `nav.tab`, `settings.section`, theme tokens. Third-party web plugins run in a sandboxed frame unless an admin trusts them.

### Status

The details above describe the target. See the tracking issue [#2114](https://github.com/BerriAI/moyai/issues/2114) for what has landed.

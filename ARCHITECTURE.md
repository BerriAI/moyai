# Architecture

> This describes the target, not the code as it is today. The package and API names below are not all in the repo yet. See [#2114](https://github.com/BerriAI/moyai/issues/2114) for what has landed, and the [README](README.md#architecture) for the packages that exist now.

Moyai has two packages. Everything else is an app or a plugin.

- `@moyai/core` runs one agent turn. It picks a harness, talks to the LiteLLM gateway, streams events and runs hooks. It works on its own, with no server.
- `@moyai/durable` is the server. It adds sessions and queueing, the sandbox, credentials, crash recovery, the event log and the plugin host.
- Apps and plugins are the web app, Slack, Teams, GitHub, bots and automations. They use the public API only.

```mermaid
flowchart TB
  subgraph APPS["Apps and plugins (ours and yours)"]
    WEB[Web app]
    SLACK[Slack, Teams]
    GH[GitHub, PRs]
    BOTS[Bots, automations]
    YOURS[Your plugin]
  end
  subgraph DURABLE["@moyai/durable (the server)"]
    SESS[Sessions and queue]
    SBX[Sandbox]
    REC[Recovery]
    CRED[Credentials]
    LOG[Event log]
    HOST[Plugin host]
  end
  subgraph CORE["@moyai/core (thin, runs anywhere)"]
    RUN["run()"]
    REG[Harness registry]
    HOOKS[Hooks]
  end
  HARN[Harnesses: Claude Code, Codex, Pi, yours]
  LLM[LiteLLM gateway]
  APPS --> DURABLE --> CORE
  CORE --> HARN
  CORE --> LLM
```

## Import rules

1. `core` imports nothing else in this repo.
2. `durable` imports `core`.
3. Apps and plugins import `durable` or `core`.
4. Nothing in `core` or `durable` imports an app or a plugin.

CI will enforce these: a PR that breaks one fails. That check is part of [#2114](https://github.com/BerriAI/moyai/issues/2114) and is not in CI yet.

## Where things go

| If it... | It belongs in |
|---|---|
| is needed to run one agent turn anywhere | core |
| keeps a turn safe or stops it being lost | durable |
| could reasonably differ between customers | a plugin |

## Extension points

- Harness: `moyai.harness({ id, launch })`
- Hooks: `moyai.before("turn" | "tool", fn)` and `moyai.after("turn" | "tool", fn)`. Before hooks fail closed. After hooks fail open.
- UI slots: `session.sidePanel`, `transcript.tool`, `transcript.event`, `nav.tab`, `settings.section`, theme tokens. Third-party web plugins run in a sandboxed frame unless an admin trusts them.

## Status

This describes the target. See the tracking issue [#2114](https://github.com/BerriAI/moyai/issues/2114) for what has landed.

# packages/server

An internal package: the Moyai control plane, with the HTTP API, sessions and the turn loop, sandboxes, credentials, the Slack, Teams and GitHub integrations and the plugin host.

## Usage

From the repo root, after `npm ci --include=dev`:

```sh
npx tsc -b packages/server             # build, with shared, core and the runner first
npm run typecheck -w packages/server
npm test -w packages/server
MOYAI_CHECKPOINT_STORAGE=local MOYAI_TEMPORAL_ENABLED=false npm run dev   # one process, port 8787
```

`npm run build -w packages/server` fails on a clean checkout, because it does not build the packages it depends on first. Plain `npm run dev` runs turns through Temporal and Postgres. The root [README](../../README.md) says how to set those up.

## Where it sits

Moyai is drawn as nested boxes: `@moyai/core` inside `@moyai/durable`, inside the outer layer of Web, Slack, CLI, desktop and plugins. The server holds code for two boxes today: the parts that keep a turn safe belong to durable, and Slack, Teams, GitHub and `src/plugins` belong to the outer layer. Today it imports `@moyai/core` and the internal shared package, plus the runner in tests. `scripts/package-boundaries.mjs` does not guard it. Nothing in core or durable may import it.

[VISION.md](VISION.md) · [ARCHITECTURE.md](../../ARCHITECTURE.md)

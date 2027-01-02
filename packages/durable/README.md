# @moyai/durable

`@moyai/durable` is the package for the server side that keeps a turn safe. It is empty today: `src/index.ts` exports nothing.

## Usage

There is nothing to import yet. Sessions and the queue, the sandbox, credentials, crash recovery, the event log and the plugin host are planned to move in from `packages/server` and `packages/runner`. [#2114](https://github.com/BerriAI/moyai/issues/2114) tracks what has landed.

It builds and typechecks from the repo root, after `npm ci --include=dev`. There is no `test` script yet.

```sh
npm run build -w packages/durable
npm run typecheck -w packages/durable
```

## Where it sits

Moyai is drawn as nested boxes: `@moyai/core` inside `@moyai/durable`, inside the outer layer of Web, Slack, CLI, desktop and plugins. Durable is the middle box. It may import `@moyai/core` and the internal `@moyai/shared` and `@moyai/runner` packages, and nothing else in this repo. `scripts/package-boundaries.mjs` enforces that.

[VISION.md](VISION.md) · [ARCHITECTURE.md](../../ARCHITECTURE.md)

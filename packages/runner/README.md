# packages/runner

An internal package: the process inside the sandbox that launches the harness, streams the turn back to the server and checkpoints the workspace.

## Usage

From the repo root, after `npm ci --include=dev`:

```sh
npx tsc -b packages/runner             # build, with shared and core first
npm run typecheck -w packages/runner
npm test -w packages/runner
npm start -w packages/runner           # listens on PORT, default 8788
```

`npm run build -w packages/runner` fails on a clean checkout, because it does not build shared and core first.

## Where it sits

Moyai is drawn as nested boxes: `@moyai/core` inside `@moyai/durable`, inside the outer layer of Web, Slack, CLI, desktop and plugins. The runner holds code for the two inner boxes that has not moved yet. Today it imports `@moyai/core` and the internal shared package. `scripts/package-boundaries.mjs` does not guard it, but it lets durable import the runner, so the runner must not import durable or the server.

[VISION.md](VISION.md) · [ARCHITECTURE.md](../../ARCHITECTURE.md)

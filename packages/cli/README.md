# packages/cli

An internal package: Moyai in your terminal, as a client of a Moyai server.

## Usage

It is not an npm workspace, so it installs on its own. From the repo root:

```sh
npm --prefix packages/cli ci --no-audit --no-fund
npm --prefix packages/cli run build    # writes packages/cli/dist/main.cjs
npm --prefix packages/cli run typecheck
npm --prefix packages/cli test
npm --prefix packages/cli run test:e2e # runs the built CLI against a fake server
node packages/cli/dist/main.cjs --help
```

`npm run cli -- --help` at the repo root does the install, build and start in one step. [docs/cli.md](../../docs/cli.md) is the user guide.

## Where it sits

Moyai is drawn as nested boxes: `@moyai/core` inside `@moyai/durable`, inside the outer layer of Web, Slack, CLI, desktop and plugins. The CLI is in the outer layer. It imports no package from this repo by name. It bundles a few source files by relative path from `../shared/src` and `../../interfaces/desktop/src`. `scripts/package-boundaries.mjs` does not guard it. Nothing in core or durable may import it.

[VISION.md](VISION.md) · [ARCHITECTURE.md](../../ARCHITECTURE.md)

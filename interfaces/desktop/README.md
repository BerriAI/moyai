# interfaces/desktop

An internal package: the Moyai desktop app, an Electron shell that shows the web app from a Moyai server and signs in through your browser.

## Usage

It is not an npm workspace, so it installs on its own. From the repo root:

```sh
npm --prefix interfaces/desktop ci --no-audit --no-fund
npm --prefix interfaces/desktop run build    # writes dist/main.cjs and dist/preload.cjs
npm --prefix interfaces/desktop run typecheck
npm --prefix interfaces/desktop test
```

[docs/desktop.md](../../docs/desktop.md) is the user guide.

## Where it sits

Moyai is drawn as nested boxes: `@moyai/core` inside `@moyai/durable`, inside the outer layer of Web, Slack, CLI, desktop and plugins. The desktop app is in the outer layer. It imports no package from this repo by name. It bundles two source files by relative path from `../../packages/shared/src`. `scripts/package-boundaries.mjs` does not guard it. Nothing in core or durable may import it.

[VISION.md](VISION.md) · [ARCHITECTURE.md](../../ARCHITECTURE.md)

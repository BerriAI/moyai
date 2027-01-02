# packages/web

An internal package: the Moyai web app, built with React, Vite and Tailwind and served by the server.

## Usage

From the repo root, after `npm ci --include=dev`:

```sh
npm run typecheck -w packages/web      # builds shared first
npm test -w packages/web
npm run build -w packages/web          # writes packages/web/dist
npm run dev:web                        # Vite on http://localhost:5173, /api proxied to the server
```

Run `typecheck` first on a clean checkout. [DESIGN.md](DESIGN.md) has the design rules and [REQUIREMENTS.md](REQUIREMENTS.md) the behaviour the tests hold.

## Where it sits

Moyai is drawn as nested boxes: `@moyai/core` inside `@moyai/durable`, inside the outer layer of Web, Slack, CLI, desktop and plugins. The web app is in the outer layer. Today the only package in this repo it imports is the internal shared package. `scripts/package-boundaries.mjs` does not guard it. Nothing in core or durable may import it.

[VISION.md](VISION.md) · [ARCHITECTURE.md](../../ARCHITECTURE.md)

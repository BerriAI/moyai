# Repository guidance

Always read [VISION.md](VISION.md) before designing or reviewing a change. If a change adds orchestration that the model or harness could do itself, simplify it.

Read [ARCHITECTURE.md](ARCHITECTURE.md) before adding a package or moving code between packages. It describes the target layout (`@moyai/core`, `@moyai/durable`, apps and plugins) and its import rules; [#2114](https://github.com/BerriAI/moyai/issues/2114) tracks what has landed.

# Moyai contributor checks

- Install dev dependencies with `npm ci --include=dev` from the repository root.
- Run `npm run typecheck` at the root, or `npm run typecheck -w @moyai/<workspace>` for a single workspace. Use these scripts rather than raw `tsc --noEmit`: consumers resolve workspace packages through their generated `dist` declarations.
- `npm test` fails when what `@moyai/core` exports differs from `packages/core/api-snapshot.txt`; `npm run api:check` runs that check alone. If you meant to change the exports, run `npm run api:update` and commit the snapshot with your change.
- Put tests that launch a built app in `e2e/` and run them with `npm run test:e2e`. Keep `npm test` working without a build of the app.
- `npm run test:e2e` runs one file at a time. The local launcher picks a port by probing for a free one and then releasing it ([#2357](https://github.com/BerriAI/moyai/issues/2357)), so files run in parallel can land on each other's ports. Keep `--test-concurrency=1` until that is fixed.

# Web UI

Before changing anything under `packages/web`, read [packages/web/DESIGN.md](packages/web/DESIGN.md), starting with its rules for every change, and the [visual direction](packages/web/ui/DESIGN.md) with its scales.

- Write sizes, weights, spacing, radii, durations and colors as the `--ui-*` tokens in `packages/web/ui/theme.css`. `npm run test -w @moyai/web` counts off-scale values per stylesheet against `packages/web/test/design-scale-baseline.json` and fails when a file gains one. Never raise a number in that file. When you remove drift, lower it with `UPDATE_DESIGN_BASELINE=1 npm run test -w @moyai/web`.
- Build pages from the shared components the design doc names. Add a missing pattern to the shared component, not to one page.
- If a change needs a value or pattern the design doc does not have, change the doc in the same pull request.

# Product surfaces to keep

- **Settings → Usage** is Moyai's own usage analytics dashboard (`UsageAnalyticsPanel`, `/api/analytics/usage`). Do not remove it or swap it for a link to the gateway. It was removed once in #1813 and restored at the owner's request. Add to it instead.
- **The usage record** behind that dashboard is stored by the server, not by the dashboard: a `tool_call` session event for every tool call and a `skill_loaded` session event for every Skills Hub load (written in `routes/gateway-relay.ts`). Keep writing both, and do not delete these rows when a session is deleted, even if the dashboard that reads them is changed or removed. `db/store.test.ts` checks that they outlive the session in Postgres.

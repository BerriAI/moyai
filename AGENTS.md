# Repository guidance

Always read [VISION.md](VISION.md) before designing or reviewing a change. If a change adds orchestration that the model or harness could do itself, simplify it.

Read [ARCHITECTURE.md](ARCHITECTURE.md) before adding a package or moving code between packages. It describes the target layout (`@moyai/core`, `@moyai/durable`, apps and plugins) and its import rules; [#2114](https://github.com/BerriAI/moyai/issues/2114) tracks what has landed.

# Moyai contributor checks

- Install dev dependencies with `npm ci --include=dev` from the repository root.
- Run `npm run typecheck` at the root, or `npm run typecheck -w @moyai/<workspace>` for a single workspace. Use these scripts rather than raw `tsc --noEmit`: consumers resolve workspace packages through their generated `dist` declarations.
- `npm test` fails when what `@moyai/core` exports differs from `packages/core/api-snapshot.txt`; `npm run api:check` runs that check alone. If you meant to change the exports, run `npm run api:update` and commit the snapshot with your change.
- Put tests that launch a built app in `e2e/` and run them with `npm run test:e2e`. Keep `npm test` working without a build of the app.

# Product surfaces to keep

- **Settings → Usage** is Moyai's own usage analytics dashboard (`UsageAnalyticsPanel`, `/api/analytics/usage`). Do not remove it or swap it for a link to the gateway. It was removed once in #1813 and restored at the owner's request. Add to it instead.
- **The usage record** behind that dashboard is stored by the server, not by the dashboard: a `tool_call` session event for every tool call and a `skill_loaded` session event for every Skills Hub load (written in `routes/gateway-relay.ts`). Keep writing both, and do not delete these rows when a session is deleted, even if the dashboard that reads them is changed or removed. `db/store.test.ts` checks that they outlive the session in Postgres.

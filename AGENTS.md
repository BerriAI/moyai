# Repository guidance

Always read [VISION.md](VISION.md) before designing or reviewing a change. If a change adds orchestration that the model or harness could do itself, simplify it.

# Moyai contributor checks

- Install dev dependencies with `npm ci --include=dev` from the repository root.
- Run `npm run typecheck` at the root, or `npm run typecheck -w @moyai/<workspace>` for a single workspace. Use these scripts rather than raw `tsc --noEmit`: consumers resolve workspace packages through their generated `dist` declarations.
- Put tests that launch a built app in `e2e/` and run them with `npm run test:e2e`. Keep `npm test` working without a build of the app.

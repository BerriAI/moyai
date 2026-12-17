# Commit contributor checks

- Install dev dependencies with `npm ci --include=dev` from the repository root.
- Run `npm run typecheck` at the root, or `npm run typecheck -w @commit/<workspace>` for a single workspace. Use these scripts rather than raw `tsc --noEmit`: consumers resolve workspace packages through their generated `dist` declarations.

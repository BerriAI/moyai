# Repository guidance

Always read [VISION.md](VISION.md) before designing or reviewing a change. If a change adds orchestration that the model or harness could do itself, simplify it.

# Moyai contributor checks

- Install dev dependencies with `npm ci --include=dev` from the repository root.
- Run `npm run typecheck` at the root, or `npm run typecheck -w @moyai/<workspace>` for a single workspace. Use these scripts rather than raw `tsc --noEmit`: consumers resolve workspace packages through their generated `dist` declarations.
- Put tests that launch a built app in `e2e/` and run them with `npm run test:e2e`. Keep `npm test` working without a build of the app.

# Secrets

The agent can read its environment, its files, and every message the runner sends it. Never put anything there that works outside the sandbox. The exceptions are `personalSecrets`, which are user secrets without a host, and a value without a host read from a secret manager, because the agent has to use them. A user secret with a host goes in `relayedSecrets`, and the agent gets a placeholder. A secret manager's value with a host gets one too.

- Declare a credential in the turn request with `secret()`. Never use `z.string()` or `env` for one. The runner then redacts it from events without further work.
- Call `reveal()` only on the line that sends the credential.
- When the agent needs to use a credential, give it a placeholder and let a relay in the runner swap in the real one. Start the relay with `listenOnLoopback`, which also closes its port to previews.
- Add the new field to the request in `packages/runner/src/agent-boundary.test.ts`. A new name in that test's expected lists is a leak, so explain it in the pull request.
- That test runs a stand-in agent. If one harness gets the credential in its own way, such as a config file, test that harness too.
- To connect another secret manager, write a `SecretSource` in `packages/server/src/credentials` and list it in `CredentialBroker`. Its `read` also returns the host an admin set for the secret, if there is one. The runner and the turn request need no change. The web app needs a settings screen for it.

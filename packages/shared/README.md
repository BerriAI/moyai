# packages/shared

An internal package of contracts that more than one package reads: Zod schemas, the protocol between the server and the runner, and the built-in harness catalog.

## Usage

```ts
import { DEFAULT_HARNESSES, HarnessEntrySchema, readableTitle } from "@moyai/shared"

// The built-in harnesses, parsed from src/harnesses.json.
console.log(DEFAULT_HARNESSES.map((harness) => harness.id))

// Every contract is a Zod schema with a matching type.
console.log(HarnessEntrySchema.safeParse({ id: "broken" }).success) // false

console.log(readableTitle("Fix the flaky sign-in test"))
```

It is not published. Inside this repo, a workspace package depends on it with `"@moyai/shared": "*"`.

Build and test it from the repo root, after `npm ci --include=dev`:

```sh
npm run build -w packages/shared
npm test -w packages/shared
```

## Where it sits

Moyai is drawn as nested boxes: `@moyai/core` inside `@moyai/durable`, inside the outer layer of Web, Slack, CLI, desktop and plugins. Shared is not one of the boxes: the runner, the server and the web app all read it. It imports no other package in this repo. `scripts/package-boundaries.mjs` does not guard it, but core may not import it and durable may.

[VISION.md](VISION.md) · [ARCHITECTURE.md](../../ARCHITECTURE.md)

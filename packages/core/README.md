# @moyai/core

`@moyai/core` holds what one agent turn needs: the LiteLLM gateway client, the harness registry and the hook runner.

## Usage

```ts
import { GatewayClient, HarnessRegistry, HookRunner } from "@moyai/core"

const harnesses = new HarnessRegistry().register({
  id: "my-harness",
  launch: { executable: "my-harness", args: ["--acp"] },
})

// A before hook that throws blocks the tool call.
const hooks = new HookRunner<{ turn: { prompt: string }; tool: { name: string } }>()
hooks.before("tool", (call) => {
  if (call.name === "delete_everything") throw new Error("not allowed")
})
const result = await hooks.runBefore("tool", { name: "delete_everything" })
console.log(result.blocked, harnesses.get("my-harness")?.launch.executable) // true my-harness

const gateway = new GatewayClient({ gateway: "http://localhost:4000", apiKey: process.env.LITELLM_API_KEY })
console.log((await gateway.models()).status) // HTTP status of the model list request
```

It is not published to npm yet. Inside this repo, a workspace package depends on it with `"@moyai/core": "*"`. `run()` is not here yet ([#2126](https://github.com/BerriAI/moyai/issues/2126)), and the turn loop does not call the hooks yet ([#2129](https://github.com/BerriAI/moyai/issues/2129)).

Build and test it from the repo root, after `npm ci --include=dev`:

```sh
npm run build -w packages/core
npm test -w packages/core
```

## Where it sits

Moyai is drawn as nested boxes: `@moyai/core` inside `@moyai/durable`, inside the outer layer of Web, Slack, CLI, desktop and plugins. Core is the innermost box. It may import no other package in this repo, and `scripts/package-boundaries.mjs` enforces that.

[VISION.md](VISION.md) · [ARCHITECTURE.md](../../ARCHITECTURE.md)

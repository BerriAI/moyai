# Add your own harness

A harness is the coding agent that does the work in a turn. Moyai ships several (Claude Code, Codex, Hermes and others). `moyai.harness()` adds one that is not in that list, without editing Moyai.

```ts
import { Moyai } from "@moyai/core"

const moyai = new Moyai({ gateway: "https://litellm.example.com", apiKey: process.env.LITELLM_API_KEY })

moyai.harness({
  id: "my-agent",
  launch: { executable: "my-agent-acp", args: ["--stdio"] },
  env: { MY_AGENT_MODE: "fast" },
})
```

| Field | Meaning |
| --- | --- |
| `id` | Your name for the harness. Use one that no built-in harness uses. |
| `launch.executable` | The program to start: a command on `PATH`, or an absolute path. |
| `launch.args` | Arguments passed to it. Use `[]` for none. |
| `env` | Environment the process starts with. Optional. A value set by the turn or by the host process wins. |

`moyai.harness()` throws if the id or the executable is empty, or if the id is already registered on that instance.

## What the program must do

It must speak [ACP](https://agentclientprotocol.com) v1 over stdin and stdout, the same protocol every built-in harness uses. Moyai starts it in the workspace, sends `initialize`, `session/new` and `session/prompt`, and turns its `session/update` messages into the turn's events.

Moyai gives the process the gateway to call: `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` and the chosen model in `MOYAI_MODEL_ID`. These always come from Moyai, so `env` cannot replace them.

## Only what you registered can start

A turn names its harness by `id`, with the executable and arguments it expects. Moyai starts the process only when all three match the registration:

- Other arguments for a registered id: the turn fails with `Harness launch configuration is not in the allowlist`.
- Another executable, or an id nobody registered: the program is never started. The turn is handled like one whose harness is not installed, by calling the gateway directly with no harness.
- The id of a built-in harness: the built-in launch is used and the registration is ignored.
- A relative path such as `./my-agent-acp` as the executable: refused, because it would start from the workspace, which the agent can write to.

## Where this works today

- **Code that runs turns itself.** Pass `moyai.harnesses` to the runner's `AcpBridge` (`new AcpBridge({ harnesses: moyai.harnesses })`). `packages/runner/src/registered-harness.test.ts` is a complete example, including a small ACP program. Or call `moyai.run()`, which starts the harness itself with no server: see [Run a turn with `@moyai/core`](core.md).
- **A Moyai server.** The server does not load registrations yet. To add a harness to a deployment, keep using the [Custom ACP harness](operations.md): put an ACP v1 executable named `moyai-custom-acp` on the runner image's `PATH` and choose Custom ACP in the UI. That path is unchanged.

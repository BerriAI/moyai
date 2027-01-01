# Run a turn with `@moyai/core`

`@moyai/core` runs one agent turn in your own process. It starts a harness, sends it a prompt and streams back what the harness does. It needs no Moyai server.

> **Core alone gives you no sandbox and no crash recovery.** The harness runs as you, in the folder you name, with your files, credentials and network. Core refuses every tool call the harness asks permission for unless you set a `before("tool")` hook, and a harness that never asks is not checked at all. If your process or the harness dies, the turn is lost and nothing resumes it. Sessions, the sandbox, credentials and recovery come from the Moyai server.

The package lives in this repository at `packages/core` and is not published to npm yet. `run()` is tested on Linux only. On Windows the harness executable must be a program, not a `.cmd` or `.bat` command shim.

## Run one turn

```ts
import { Moyai } from "@moyai/core"

const apiKey = process.env.LITELLM_API_KEY
if (!apiKey) throw new Error("Set LITELLM_API_KEY before running this example")
const moyai = new Moyai({ gateway: "https://litellm.example.com", apiKey })

moyai.harness({
  id: "my-agent",
  launch: { executable: "my-agent-acp", args: [] },
  env: { MY_AGENT_LOG_LEVEL: "warn" },
})

const { events } = moyai.run({
  harness: "my-agent",
  model: "claude-sonnet-5-5",
  prompt: "Fix the failing test",
  workspace: process.cwd(),
})

for await (const event of events) {
  if (event.type === "update" && event.update.sessionUpdate === "agent_message_chunk" && event.update.content.type === "text") {
    process.stdout.write(event.update.content.text)
  }
  if (event.type === "done") console.log(`\n${event.stopReason}`)
}
```

- **Harness.** Any program that speaks the [Agent Client Protocol](https://agentclientprotocol.com) over stdio. See [Add your own harness](custom-harness.md). Core starts `launch.executable` with `launch.args` in `workspace`. `env` holds defaults: a variable already set in your own environment wins.
- **Gateway.** Core gives the harness the gateway in `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY`, and the model in `MOYAI_MODEL_ID`. These are the variables a Moyai server gives it, and `env` cannot replace them. A `Moyai` created with `{ server }` cannot `run()`: the server runs its own turns.
- **Model.** Core selects `model` through the harness's ACP model option. A harness that has no way to take a model keeps its own default.
- **Events.** Each `update` event carries one ACP session update exactly as the harness sent it. The last event is `done` with the stop reason. The turn starts when you start reading `events`. Leaving the loop early stops the harness and the processes it started, and so does interrupting your script. A slow reader slows the harness down; core holds at most about 1,000 events.
- **Errors.** `run()` throws for a harness that was never added. Reading `events` throws if the harness cannot start, exits early or fails the prompt. An early exit names the harness and includes the end of its stderr.

## Hooks and permissions

```ts
moyai.before("turn", turn => ({ ...turn, instructions: ["Answer in one paragraph."] }))
moyai.before("tool", tool => {
  if (tool.kind === "execute") throw new Error("no shell commands")
})
moyai.after("turn", turn => console.log(turn.result?.status))
```

- `before("turn")` runs before the harness starts. It may return a changed turn: `run()` reads its `prompt` and `instructions`, and sends the instructions ahead of the prompt. A throw or a timeout blocks the turn, and the harness never starts.
- `before("tool")` is the permission policy. When the harness asks permission for a tool call, the hooks see `{ toolCallId, title, kind, input }`. The call is allowed if a hook is set and none throws. Core only ever gives a one-time answer, allow or refuse: if the harness offers nothing but "always" options, the request is cancelled. The hook also gets what earlier updates said about the call, so a request that carries only an id still shows its title and input. With no `before("tool")` hook, every request is refused. A harness running in a mode that never asks does not reach this hook.
- `after("turn")` runs last, however the turn ended. It gets what was asked plus `result`: `completed`, `failed` or `interrupted`, with the reply so far or the error. A turn the harness reports as cancelled counts as `interrupted`. A throw is logged and ignored.
- A `before("tool")` hook cannot change a tool call. Core has no way to send a changed call back to the harness, so if a hook returns or edits a different call, that call is refused. Throw to refuse; return nothing to allow.
- If the turn stops while a `before("tool")` hook is still deciding, the hook's `signal` aborts and its answer is ignored. Watch `signal` in a hook that waits on something slow.
- `run()` does not call `after("tool")` hooks yet.
- `before` and `after` return a function that removes the hook.

## Test without a model

`@moyai/core/testing` exports a fake harness that replays scripted ACP turns. It is a real ACP process, launched the same way as any other harness, so your tests exercise the real path with no model and no network.

```ts
import { Moyai } from "@moyai/core"
import { fakeHarness } from "@moyai/core/testing"

const fake = fakeHarness({
  turns: [
    { steps: ["Reading the file. ", { sessionUpdate: "tool_call", toolCallId: "call-1", title: "Read README.md", status: "completed" }, "Done."] },
    { steps: ["partial answer"], error: "model overloaded" },
  ],
})

const moyai = new Moyai({ gateway: "http://127.0.0.1:4000", apiKey: "unused" }).harness(fake)
const { events } = moyai.run({ harness: "fake", model: "any", prompt: "Summarise the README", workspace: process.cwd() })
for await (const event of events) { /* assert on the events */ }

fake.requests() // what the harness was asked: launch, initialize, session/new, session/set_model, session/prompt, permission
fake.close()    // removes its temporary files; they also go when the process exits
```

- A step is an ACP session update. A plain string is shorthand for an agent message chunk.
- `{ requestPermission: { toolCall, options } }` asks the client for permission, and the answer is recorded under `permission`.
- `stopReason` defaults to `end_turn`. `error` fails the prompt after the steps.
- Each `run()` plays the next turn. A run past the last turn fails.
- The fake keeps its script and log in files only you can read, so launch it as the user that created it.
- `models: ["small", "large"]` makes the fake offer an ACP model option. The model a run selects is recorded under `session/set_config_option`.

A runnable example is at [`packages/core/examples/fake-turn.mjs`](../packages/core/examples/fake-turn.mjs).

// One agent turn with @moyai/core alone: no server, and no model because the harness is the fake one.
// Build first (npm run build), then: node packages/core/examples/fake-turn.mjs
import { Moyai } from "@moyai/core"
import { fakeHarness } from "@moyai/core/testing"

// The fake harness calls no model, so this gateway is never reached.
const moyai = new Moyai({ gateway: "http://127.0.0.1:4000", apiKey: "unused" })
moyai.harness(fakeHarness({ turns: [{ steps: ["Hello ", "from the fake harness."] }] }))

const { events } = moyai.run({ harness: "fake", model: "any-model", prompt: "Say hello", workspace: process.cwd() })
for await (const event of events) {
  if (event.type === "update" && event.update.sessionUpdate === "agent_message_chunk" && event.update.content.type === "text") {
    process.stdout.write(event.update.content.text)
  }
  if (event.type === "done") process.stdout.write(`\n[${event.stopReason}]\n`)
}

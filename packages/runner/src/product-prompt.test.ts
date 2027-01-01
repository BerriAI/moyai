// Characterization test for the product prompt every turn receives.
// It pins the text byte for byte, as delivered to the model, so a refactor
// that builds the prompt from ordered fragments can prove it changed nothing.
//
// The expected text lives in ./prompt-snapshots. After an intended wording
// change, regenerate it with:
//   UPDATE_PROMPT_SNAPSHOTS=1 npm run test -w @moyai/runner
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { DEFAULT_HARNESSES, RunnerTurnRequestSchema, type RunnerStreamEvent } from "@moyai/shared"

// The prompt reads the deployment URL once, when the module loads, so it is
// fixed before the runner is imported.
process.env.MOYAI_PUBLIC_URL = "https://moyai.example.test/"
const { AcpBridge } = await import("./acp-bridge.js")

const snapshots = new URL("./prompt-snapshots/", import.meta.url)

/** Compares text with a checked-in file. The file ends with one extra newline. */
function assertSnapshot(name: string, actual: string | undefined) {
  assert.equal(typeof actual, "string", `${name}: there was no text to compare`)
  const file = new URL(name, snapshots)
  if (process.env.UPDATE_PROMPT_SNAPSHOTS === "1") {
    mkdirSync(snapshots, { recursive: true })
    writeFileSync(file, actual + "\n")
  }
  assert.equal(actual + "\n", readFileSync(file, "utf8"), `${name} no longer matches the assembled text`)
}

describe("product prompt delivered to the model", () => {
  it("is the system message of the text-only gateway fallback, followed by the fallback notice and handoff context", async t => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-product-prompt-"))
    t.after(() => rm(workspaceDir, { recursive: true, force: true }))
    let messages: Array<{ role: string; content: string }> | undefined
    const gateway = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      messages = JSON.parse(Buffer.concat(chunks).toString()).messages
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n')
    })
    await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve))
    t.after(() => { gateway.closeAllConnections(); gateway.close() })
    const { port } = gateway.address() as { port: number }
    const request = RunnerTurnRequestSchema.parse({
      sessionId: "session", runId: "run", writerEpoch: 1, prompt: "What changed?", modelId: "model",
      // An adapter that cannot start sends the turn to the gateway, which makes the whole system message visible.
      harness: { ...DEFAULT_HARNESSES[0], name: "Claude Code", command: "moyai-test-nonexistent-adapter" },
      gatewayBaseUrl: `http://127.0.0.1:${port}/v1`, gatewayApiKey: "",
      attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "claude-code" },
      workspaceInstructions: "Workspace rules that need tools.",
      workspaceFiles: { ".moyai/handoff-context.md": "Earlier harness summary" },
    })
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn(request, workspaceDir, new AbortController().signal, event => events.push(event))

    assert.deepEqual(messages?.map(message => message.role), ["system", "user"])
    assertSnapshot("gateway-fallback.system.txt", messages?.[0].content)
    // The fallback cannot run tools, so the workspace rules stay out and the user's message is unchanged.
    assert.equal(messages?.[1].content, "What changed?")
    assert.deepEqual(events.at(-1), { type: "complete", text: "ok", blankFinal: false })
  })
})

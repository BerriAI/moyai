import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, type TestContext } from "node:test"
import { DEFAULT_HARNESSES, RunnerStreamEventSchema, type RunnerStreamEvent } from "@moyai/shared"
import { AcpBridge } from "./acp-bridge.js"
import { DeltaRedactor } from "./delta-redactor.js"
import { createRunnerApp } from "./index.js"

const secret = "sk-4f9a1c7e2b"

function stream(secrets: string[], chunks: string[]) {
  const redactor = new DeltaRedactor(secrets)
  const sent = chunks.map(chunk => redactor.push(chunk))
  return { sent, text: sent.join("") + redactor.flush() }
}

it("streams ordinary text without holding any of it back", () => {
  assert.deepEqual(stream([secret], ["Hello ", "world", "."]).sent, ["Hello ", "world", "."])
})

it("redacts a secret however it is split across deltas", () => {
  const raw = `The key is ${secret}, keep it safe.`
  for (let size = 1; size <= raw.length; size++) {
    const chunks = raw.match(new RegExp(`[^]{1,${size}}`, "g"))!
    const { sent, text } = stream([secret], chunks)
    assert.equal(text, "The key is [REDACTED], keep it safe.", `chunk size ${size}`)
    // No prefix of the stream so far may show the secret or a cut-off piece of it.
    assert.ok(!sent.join("").includes(secret.slice(0, 4)), `chunk size ${size}`)
  }
})

it("releases text that only looked like the start of a secret", () => {
  const redactor = new DeltaRedactor([secret])
  assert.equal(redactor.push("Use sk-4f"), "Use ")
  assert.equal(redactor.push("oo instead"), "sk-4foo instead")
  assert.equal(redactor.flush(), "")
})

it("does not cut through one secret while holding the start of another", () => {
  // "cd" could start the second secret, but it is also the end of the first.
  const { sent, text } = stream(["abcd", "cdxyz"], ["abcd", " done"])
  assert.equal(text, "[REDACTED] done")
  assert.ok(!sent.join("").includes("ab"))
})

it("redacts a secret that is registered after the stream started", () => {
  const secrets: string[] = []
  const redactor = new DeltaRedactor(secrets)
  assert.equal(redactor.push("before "), "before ")
  secrets.push(secret)
  assert.equal(redactor.push(secret.slice(0, 5)) + redactor.push(secret.slice(5)) + redactor.flush(), "[REDACTED]")
})

it("flushes a held tail when the segment ends", () => {
  const redactor = new DeltaRedactor([secret])
  assert.equal(redactor.push("ends with sk-"), "ends with ")
  assert.equal(redactor.flush(), "sk-")
  assert.equal(redactor.flush(), "")
})

/** Runs one personal-secret turn whose harness is `runTurn`, and returns what the runner streamed. */
async function personalTurn(t: TestContext, personal: string, runTurn: AcpBridge["runTurn"], stop = false) {
  const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-delta-redactor-test-"))
  const runner = createRunnerApp({ workspaceDir })
  t.after(async () => {
    await runner.close()
    await rm(workspaceDir, { recursive: true, force: true })
  })
  t.mock.method(AcpBridge.prototype, "runTurn", async (...args: Parameters<AcpBridge["runTurn"]>) => {
    await runTurn(...args)
    if (!stop) return
    // Stop the turn the way the server does, then wait for the runner to notice.
    void runner.inject({ method: "POST", url: "/turns/run/interrupt" })
    await new Promise<void>(resolve => args[2].addEventListener("abort", () => resolve(), { once: true }))
  })
  const response = await runner.inject({ method: "POST", url: "/turns", payload: {
    sessionId: "session", runId: "run", writerEpoch: 1, prompt: "test", modelId: "model",
    harness: DEFAULT_HARNESSES[0], gatewayBaseUrl: "https://gateway.example", gatewayApiKey: "",
    personalSecrets: { EXAMPLE: personal },
    attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "claude-code" },
  } })
  assert.ok(!response.body.includes(personal))
  const events: RunnerStreamEvent[] = response.body.trim().split("\n").map(line => RunnerStreamEventSchema.parse(JSON.parse(line)))
  return { events: events.filter(event => event.type !== "native_session") }
}

it("keeps holding a possible secret across a progress update for a running tool", async t => {
  const personal = `sk-${randomUUID()}`
  const tool = { type: "tool_call", callId: "build", name: "Build", input: {} } as const
  const { events } = await personalTurn(t, personal, async (_req, _dir, _signal, emit) => {
    emit(tool)
    emit({ type: "delta", text: `The key is ${personal.slice(0, 12)}` })
    emit(tool)
    emit({ type: "delta", text: `${personal.slice(12)}, done.` })
    emit({ type: "complete", text: "ok" })
  })
  assert.deepEqual(events, [
    tool, { type: "delta", text: "The key is " }, tool, { type: "delta", text: "[REDACTED], done." }, { type: "complete", text: "ok" },
  ])
})

it("sends the held end of a reply before a new tool call and at the end of the turn", async t => {
  const personal = `sk-${randomUUID()}`
  const tool = { type: "tool_call", callId: "build", name: "Build", input: {} } as const
  const { events } = await personalTurn(t, personal, async (_req, _dir, _signal, emit) => {
    emit({ type: "delta", text: "Keys start with sk-" })
    emit(tool)
    emit({ type: "delta", text: "Yours starts with sk-" })
    emit({ type: "complete", text: "ok" })
  })
  assert.deepEqual(events, [
    { type: "delta", text: "Keys start with " }, { type: "delta", text: "sk-" }, tool,
    { type: "delta", text: "Yours starts with " }, { type: "delta", text: "sk-" }, { type: "complete", text: "ok" },
  ])
})

it("keeps the held end of a reply when the harness fails", async t => {
  const { events } = await personalTurn(t, `sk-${randomUUID()}`, async (_req, _dir, _signal, emit) => {
    emit({ type: "delta", text: "Keys start with sk-" })
    throw new Error("Adapter crashed")
  })
  assert.deepEqual(events, [
    { type: "delta", text: "Keys start with " }, { type: "delta", text: "sk-" }, { type: "error", message: "Adapter crashed" },
  ])
})

it("keeps the held end of a reply when the turn is stopped", async t => {
  const { events } = await personalTurn(t, `sk-${randomUUID()}`, async (_req, _dir, _signal, emit) => {
    emit({ type: "delta", text: "Keys start with sk-" })
  }, true)
  assert.deepEqual(events, [
    { type: "delta", text: "Keys start with " }, { type: "delta", text: "sk-" }, { type: "interrupted" },
  ])
})

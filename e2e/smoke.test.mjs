import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"

// The one test every change should keep green: a person's message goes in over HTTP, the server hands the
// turn to a runner, and the reply comes back on the session's event stream. Nothing here needs a real
// model, a harness, a database or the network, so it finishes in a few seconds.

/** @type {{ model: string, messages: { role: string, content: string }[], key: string | undefined }[]} */
const modelCalls = []
let gateway, app, origin, home
/** While set, the gateway stops after the first piece of a reply until this is released. */
let midReply

/** Stands in for the AI gateway: it says "pong" in two pieces, or fails when the newest message asks it to. */
async function startGateway() {
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    if (req.method !== "POST") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [] }))
    const { model, messages } = JSON.parse(body)
    modelCalls.push({ model, messages, key: req.headers.authorization })
    if (messages.at(-1).content.endsWith("please fail")) return res.writeHead(502).end("model exploded")
    res.writeHead(200, { "content-type": "text/event-stream" })
    const piece = content => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
    piece("po")
    await midReply?.promise
    piece("ng")
    res.end("data: [DONE]\n\n")
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  return server
}

before(async () => {
  gateway = await startGateway()
  home = mkdtempSync(join(tmpdir(), "moyai-smoke-"))
  app = spawn(process.execPath, [fileURLToPath(new URL("smoke-app.mjs", import.meta.url))], {
    env: {
      PATH: process.env.PATH, HOME: home,
      MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false",
      // This test's own idle connections would otherwise hold the server open for its default 45 seconds.
      MOYAI_HTTP_DRAIN_SECONDS: "1",
      MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_LOCAL_CHECKPOINT_DIR: join(home, "checkpoints"),
      LITELLM_API_BASE: `http://127.0.0.1:${gateway.address().port}/v1`, LITELLM_API_KEY: "smoke-key",
    },
    stdio: ["ignore", "pipe", "inherit"],
  })
  for await (const line of createInterface({ input: app.stdout })) {
    if (line.startsWith("Open ")) {
      origin = line.slice(5)
      break
    }
  }
  assert.ok(origin, "the server stopped before it was listening")
  // Nothing reads the server's later output, and a full pipe would stall it.
  app.stdout.resume()
}, { timeout: 30_000 })

after(async () => {
  if (app && app.exitCode === null && app.signalCode === null) {
    const stuck = setTimeout(() => app.kill("SIGKILL"), 10_000)
    app.kill()
    await once(app, "exit")
    clearTimeout(stuck)
  }
  gateway?.close()
  if (home) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

const post = (path, body) => fetch(origin + path, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
})

/** Opens a session's event stream from a cursor. `until` reads on until an event matches and returns everything read so far. */
async function openStream(sessionId, afterSeq = 0) {
  const response = await fetch(`${origin}/api/sessions/${sessionId}/events?afterSeq=${afterSeq}`, { signal: AbortSignal.timeout(15_000) })
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-type"), /^text\/event-stream/)
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  const events = []
  let buffered = "", checked = 0
  return {
    async until(matches) {
      for (;;) {
        while (checked < events.length) if (matches(events[checked++])) return [...events]
        const { done, value } = await reader.read()
        assert.ok(!done, `the stream closed early: ${JSON.stringify(events.map(event => event.kind))}`)
        buffered += value
        const frames = buffered.split("\n\n")
        buffered = frames.pop()
        for (const frame of frames) {
          const lines = frame.split("\n")
          const data = lines.find(line => line.startsWith("data: "))
          if (!data) continue // a keep-alive comment
          const event = JSON.parse(data.slice(6))
          // A browser resumes from the frame's id, so it has to be the event's own position.
          assert.equal(lines.find(line => line.startsWith("id: ")), `id: ${event.seq}`)
          events.push(event)
        }
      }
    },
    close: () => reader.cancel().catch(() => {}),
  }
}

/** Follows a session's event stream from a cursor until one run's reply or error arrives. */
async function streamUntilRunEnds(sessionId, runId, afterSeq = 0) {
  const stream = await openStream(sessionId, afterSeq)
  try {
    return await stream.until(event => event.runId === runId && ["assistant_message", "error"].includes(event.kind))
  } finally {
    await stream.close()
  }
}

/** The run and its session settle just after the last event, so wait for both. */
async function sessionWhenFinished(sessionId, runId) {
  for (const deadline = Date.now() + 10_000; ;) {
    const detail = await (await fetch(`${origin}/api/sessions/${sessionId}`)).json()
    const run = detail.runs.find(run => run.id === runId)
    if (run?.finishedAt && detail.session.status === (run.status === "failed" ? "failed" : "idle")) return { ...detail, run }
    assert.ok(Date.now() < deadline, `run ${runId} never finished: ${JSON.stringify(run)}, session ${detail.session.status}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

const kinds = events => events.map(event => event.kind)
const typed = events => events.filter(event => event.kind === "assistant_delta").map(event => event.payload.text).join("")

test("a message becomes a streamed reply and a completed run, and the next message continues the same session", { timeout: 30_000 }, async () => {
  midReply = Promise.withResolvers()
  const created = await post("/api/sessions", { prompt: "ping", harnessId: "claude-code", modelId: "claude-test", operationKey: "smoke-1" })
  assert.equal(created.status, 201, await created.clone().text())
  const { session, run } = await created.json()
  assert.equal(run.sessionId, session.id)
  assert.equal(run.prompt, "ping")
  assert.deepEqual([session.harnessId, session.modelId, run.harnessId, run.modelId], ["claude-code", "claude-test", "claude-code", "claude-test"])

  // The reply is delivered as the model writes it: its first piece arrives while the model is still mid-reply.
  const live = await openStream(session.id)
  let first
  try {
    const early = await live.until(event => event.kind === "assistant_delta")
    assert.deepEqual(early.at(-1).payload, { text: "po" })
    assert.ok(!kinds(early).includes("assistant_message"))
    const during = await (await fetch(`${origin}/api/sessions/${session.id}`)).json()
    assert.deepEqual([during.session.status, during.runs[0].status, during.runs[0].finishedAt ?? null], ["running", "running", null])
    midReply.resolve()
    first = await live.until(event => event.kind === "assistant_message")
  } finally {
    midReply.resolve()
    midReply = undefined
    await live.close()
  }
  // Every event belongs to this session and run, and positions count up from 1 with no gaps.
  assert.deepEqual(first.map(event => event.seq), first.map((_, index) => index + 1))
  assert.deepEqual([...new Set(first.map(event => event.sessionId))], [session.id])
  assert.deepEqual([...new Set(first.map(event => event.runId))], [run.id])
  // The person's message opens the turn, a sandbox is bound before any reply text, and the whole reply closes it.
  assert.deepEqual(first[0].payload, { text: "ping", userId: session.userId, userAuthored: true })
  assert.deepEqual(kinds(first).filter(kind => kind !== "status" && kind !== "assistant_delta"), ["user_message", "sandbox_allocated", "assistant_message"])
  assert.ok(kinds(first).indexOf("sandbox_allocated") < kinds(first).indexOf("assistant_delta"))
  assert.equal(typed(first), "pong", "the reply streams piece by piece before the whole message")
  assert.deepEqual(first.at(-1).payload, { text: "pong" })

  const finished = await sessionWhenFinished(session.id, run.id)
  assert.equal(finished.run.status, "completed", finished.run.error)
  assert.equal(finished.run.error, null)
  assert.equal(finished.session.status, "idle")
  assert.ok(finished.session.sandboxId, "the sandbox stays bound for the next turn")
  assert.equal(finished.session.latestEventSeq, first.at(-1).seq)
  // What was streamed is what was stored.
  assert.deepEqual(finished.events, first)

  // The model was asked once, for the chosen model, with the gateway's key and the person's words.
  assert.equal(modelCalls.length, 1)
  assert.deepEqual([modelCalls[0].model, modelCalls[0].key], ["claude-test", "Bearer smoke-key"])
  assert.deepEqual(modelCalls[0].messages.filter(message => message.role !== "system"), [{ role: "user", content: "ping" }])

  // Sending the same operation again returns the run it already made instead of starting another.
  const repeated = await post(`/api/sessions/${session.id}/messages`, { content: "ping", operationKey: "smoke-1" })
  assert.equal(repeated.status, 202)
  const again = await repeated.json()
  assert.deepEqual([again.deduplicated, again.run.id], [true, run.id])

  const sent = await post(`/api/sessions/${session.id}/messages`, { content: "ping again", operationKey: "smoke-2" })
  assert.equal(sent.status, 202, await sent.clone().text())
  const next = (await sent.json()).run
  assert.notEqual(next.id, run.id)
  // A stream resumed from a cursor carries only what came after it.
  const second = await streamUntilRunEnds(session.id, next.id, first.at(-1).seq)
  assert.deepEqual(second.map(event => event.seq), second.map((_, index) => first.at(-1).seq + 1 + index))
  assert.deepEqual([...new Set(second.map(event => event.runId))], [next.id])
  // The sandbox is still bound, so the second turn does not allocate one.
  assert.deepEqual(kinds(second).filter(kind => kind !== "status" && kind !== "assistant_delta"), ["user_message", "assistant_message"])
  assert.equal(second[0].payload.text, "ping again")
  assert.deepEqual(second.at(-1).payload, { text: "pong" })

  const continued = await sessionWhenFinished(session.id, next.id)
  assert.deepEqual(Object.fromEntries(continued.runs.map(run => [run.prompt, run.status])), { ping: "completed", "ping again": "completed" })
  assert.equal(continued.session.status, "idle")
  assert.equal(continued.session.sandboxId, finished.session.sandboxId)
  assert.deepEqual(continued.events, [...first, ...second])
  // The second turn reaches the model with the first one as its history.
  assert.equal(modelCalls.length, 2)
  assert.deepEqual(modelCalls[1].messages.filter(message => message.role !== "system"), [
    { role: "user", content: "ping" }, { role: "assistant", content: "pong" }, { role: "user", content: "ping again" },
  ])
})

test("a turn the model fails ends as a failed run with its error on the stream, and the session takes the next message", { timeout: 30_000 }, async () => {
  const created = await post("/api/sessions", { prompt: "please fail", harnessId: "claude-code", modelId: "claude-test" })
  assert.equal(created.status, 201, await created.clone().text())
  const { session, run } = await created.json()

  const failed = await streamUntilRunEnds(session.id, run.id)
  assert.equal(failed[0].kind, "user_message")
  assert.ok(!kinds(failed).includes("assistant_message"))
  assert.equal(failed.at(-1).kind, "error")
  assert.equal(failed.at(-1).payload.status, "failed")
  assert.match(failed.at(-1).payload.message, /502.*model exploded/)

  const finished = await sessionWhenFinished(session.id, run.id)
  assert.equal(finished.run.status, "failed")
  assert.match(finished.run.error, /502.*model exploded/)
  assert.equal(finished.session.status, "failed")
  assert.deepEqual(finished.events, failed)

  const sent = await post(`/api/sessions/${session.id}/messages`, { content: "ping" })
  assert.equal(sent.status, 202, await sent.clone().text())
  const next = (await sent.json()).run
  const recovered = await streamUntilRunEnds(session.id, next.id, failed.at(-1).seq)
  assert.equal(recovered[0].payload.text, "ping")
  assert.deepEqual(recovered.at(-1).payload, { text: "pong" })
  const after = await sessionWhenFinished(session.id, next.id)
  assert.equal(after.run.status, "completed", after.run.error)
  assert.equal(after.session.status, "idle")
  assert.deepEqual(Object.fromEntries(after.runs.map(run => [run.prompt, run.status])), { "please fail": "failed", ping: "completed" })
})

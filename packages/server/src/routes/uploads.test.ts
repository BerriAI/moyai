import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { signSessionToken } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { PostgresStore } from "../db/store.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { uploadToken } from "../runtime/delegation-access.js"

const config = loadConfig({ MOYAI_AUTH_MODE: "local", MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false" })
function auth(id: string) {
  const token = signSessionToken({ id, name: id, email: `${id}@example.test`, role: "member", teamId: null }, config.sessionSecret)
  return { authorization: `Bearer ${token}` }
}

for (const backend of ["memory", "postgres"]) test(`${backend} binds multipart attachments to the submitted turn and its transcript`, async t => {
  const database = process.env.MOYAI_TEST_DATABASE_URL
  if (backend === "postgres" && !database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
  const { app, store, close } = await createServer({
    config, sandboxes: new WarmEndpointPoolProvider([]),
    store: backend === "postgres" ? new PostgresStore(database!) : undefined,
  })
  t.after(close)
  const owner = auth(randomUUID())
  const operationKey = randomUUID()
  async function send(name: string, contents: Uint8Array<ArrayBuffer>) {
    const form = new FormData()
    form.set("message", JSON.stringify({ operationKey, prompt: "read" }))
    form.set("files", new Blob([contents]), name)
    const body = new Response(form)
    return app.inject({
      method: "POST", url: "/api/sessions", payload: Buffer.from(await body.arrayBuffer()),
      headers: { ...owner, "content-type": body.headers.get("content-type")! },
    })
  }
  const bytes = Buffer.concat([Buffer.alloc(65535, 65), Buffer.from("🗿 notes")])
  assert.equal((await send("incomplete.md", bytes.subarray(0, 65536))).statusCode, 400)
  for (const name of ["photo.png", "file.zip", "payload.exe"]) assert.equal((await send(name, bytes)).statusCode, 400)
  const first = await send("notes.md", bytes)
  assert.equal(first.statusCode, 201, first.body)
  const { session, event, run } = first.json()
  assert.equal((await send("notes.md", bytes)).json().session.id, session.id)
  assert.equal((await send("notes.md", Buffer.from("changed"))).statusCode, 409)
  const [{ id }] = event.payload.uploads
  const url = `/api/sessions/${session.id}/uploads/${id}?seq=${event.seq}`
  assert.equal((await app.inject({ url, headers: auth("other") })).statusCode, 404)
  assert.equal((await app.inject({ url })).statusCode, 401)
  const file = await app.inject({ url, headers: owner })
  assert.deepEqual(file.rawPayload, bytes)
  assert.equal(Number(file.headers["content-length"]), bytes.length)
  assert.equal(file.headers["x-content-type-options"], "nosniff")
  assert.match(String(file.headers["content-disposition"]), /^attachment/)
  await store.updateRun(run.id, { status: "running", finishedAt: null })
  const read = (token: string) => app.inject({
    method: "POST", url: "/api/internal/uploads", payload: { runId: run.id, id }, headers: { authorization: `Bearer ${token}` },
  })
  const token = uploadToken(config, run.id)
  assert.equal((await read(uploadToken(config, "another"))).statusCode, 401)
  assert.deepEqual((await read(token)).rawPayload, bytes)
  await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
  assert.equal((await read(token)).statusCode, 403)
  const fork = await store.createSession({ ...session, id: randomUUID(), latestEventSeq: 0 })
  await store.copyTranscript((await store.getSession(session.id))!, fork.id, ["user_message"], "Codex")
  await store.deleteSession(session.id)
  const copied = await app.inject({ url: `/api/sessions/${fork.id}/uploads/${id}?seq=1`, headers: owner })
  assert.deepEqual(copied.rawPayload, bytes)
  await store.deleteSession(fork.id)
})

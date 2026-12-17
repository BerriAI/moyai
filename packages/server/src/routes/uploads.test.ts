import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { MAX_UPLOAD_BYTES, UPLOAD_CONTENT_TYPE } from "@moyai/shared"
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

for (const backend of ["memory", "postgres"]) test(`${backend} uploads drafts, then binds them to the sent turn and its transcript`, async t => {
  const database = process.env.MOYAI_TEST_DATABASE_URL
  if (backend === "postgres" && !database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
  const { app, store, close } = await createServer({
    config, sandboxes: new WarmEndpointPoolProvider([]),
    store: backend === "postgres" ? new PostgresStore(database!) : undefined,
  })
  t.after(close)
  const owner = auth(randomUUID())
  const operationKey = randomUUID()
  const upload = (name: string, contents: Buffer, headers: Record<string, string> = owner) => app.inject({
    method: "POST", url: `/api/uploads?name=${name}`, payload: contents, headers: { ...headers, "content-type": UPLOAD_CONTENT_TYPE },
  })
  const send = (uploadIds: string[], prompt = "read", headers = owner, key = operationKey) => app.inject({
    method: "POST", url: "/api/sessions", payload: { operationKey: key, prompt, uploadIds }, headers,
  })
  const bytes = Buffer.concat([Buffer.alloc(1024 * 1024 - 1, 65), Buffer.from("🗿 notes")])
  assert.equal((await upload("incomplete.md", bytes.subarray(0, 1024 * 1024))).statusCode, 400)
  for (const name of ["photo.png", "file.zip", "payload.exe"]) assert.equal((await upload(name, bytes)).statusCode, 400)
  assert.equal((await upload("large.md", bytes, { ...owner, "content-length": String(MAX_UPLOAD_BYTES + 1) })).statusCode, 400)
  const removed = (await upload("notes.md", bytes)).json().id
  assert.equal((await app.inject({ method: "DELETE", url: `/api/uploads/${removed}`, headers: owner })).statusCode, 200)
  const saved = await upload("notes.md", bytes)
  assert.equal(saved.statusCode, 201, saved.body)
  const { id } = saved.json()
  // A send that fails on one file keeps the others for its retry, and leaves no empty chat.
  assert.equal((await send([id, removed])).statusCode, 409)
  assert.deepEqual((await app.inject({ url: "/api/sessions", headers: owner })).json().sessions, [])
  assert.equal((await send([id], "read", auth("other"))).statusCode, 409)
  await app.inject({ method: "DELETE", url: `/api/uploads/${id}`, headers: auth("other") })
  assert.equal((await send([id, id])).statusCode, 400)
  assert.equal((await app.inject({ method: "POST", url: "/api/sessions", payload: { prompt: "read", uploadIds: [id] }, headers: owner })).statusCode, 400)
  if (backend === "memory") {
    // No transaction undoes a failed write here. The new chat is removed, and its files go back to being unsent.
    t.mock.method(store, "createRun", async () => { throw new Error("Write failed") }, { times: 1 })
    assert.equal((await send([id])).statusCode, 500)
  }
  const first = await send([id])
  assert.equal(first.statusCode, 201, first.body)
  const { session, event, run } = first.json()
  assert.deepEqual(event.payload.uploads, [{ id, name: "notes.md", size: bytes.length }])
  assert.equal((await send([id])).json().session.id, session.id)
  assert.equal((await send([id], "changed")).statusCode, 409)
  // Files left unsent never block a new one: the 25th to load replaces the oldest. A rejected file replaces nothing.
  const crowd = auth(randomUUID())
  const left: string[] = []
  for (let i = 0; i < 25; i++) left.push((await upload("a.md", Buffer.from("a"), crowd)).json().id)
  assert.equal((await upload("a.png", Buffer.from("a"), crowd)).statusCode, 400)
  assert.equal((await send([left[0]], "read", crowd)).statusCode, 409)
  assert.equal((await send([left[1], left[24]], "read", crowd)).statusCode, 201)
  // A bot task refused for one of its files, or whose write failed, can be sent again under the same key.
  const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Reader" }, headers: crowd })).json().bot
  const delegate = (uploadIds: string[]) => app.inject({ method: "POST", url: `/api/bots/${bot.id}/delegate`, payload: { operationKey, prompt: "read", uploadIds }, headers: crowd })
  assert.equal((await delegate([left[2], left[0]])).statusCode, 409)
  if (backend === "memory") {
    t.mock.method(store, "createRun", async () => { throw new Error("Write failed") }, { times: 1 })
    assert.equal((await delegate([left[2]])).statusCode, 500)
  }
  assert.equal((await delegate([left[2]])).statusCode, 201)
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
  // A sent file stays with its chat: its uploader can no longer remove it, and no other chat can take it.
  await app.inject({ method: "DELETE", url: `/api/uploads/${id}`, headers: owner })
  assert.equal((await send([id], "read", owner, randomUUID())).statusCode, 409)
  assert.equal((await app.inject({ url, headers: owner })).statusCode, 200)
  const fork = await store.createSession({ ...session, id: randomUUID(), latestEventSeq: 0 })
  await store.copyTranscript((await store.getSession(session.id))!, fork.id, ["user_message"], "Codex")
  await store.deleteSession(session.id)
  const copied = await app.inject({ url: `/api/sessions/${fork.id}/uploads/${id}?seq=1`, headers: owner })
  assert.deepEqual(copied.rawPayload, bytes)
  await store.deleteSession(fork.id)
  // A deleted chat's files are deleted with it.
  assert.equal((await send([id], "read", owner, randomUUID())).statusCode, 409)
})

import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { signSessionToken } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { uploadToken } from "../runtime/delegation-access.js"

const config = loadConfig({ MOYAI_AUTH_MODE: "local", MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false" })
function auth(id: string) {
  const token = signSessionToken({ id, name: id, email: `${id}@example.test`, role: "member", teamId: null }, config.sessionSecret)
  return { authorization: `Bearer ${token}` }
}

test("uploads validate file contents and require both session ownership and the correct run for each delivery", async t => {
  const { app, orchestrator, store, close } = await createServer({ config })
  t.after(close)
  const owner = auth("owner")
  const upload = (name: string, payload: Buffer) => app.inject({
    method: "POST", url: "/api/uploads", query: { name }, payload,
    headers: { ...owner, "content-type": "application/vnd.moyai.upload" },
  })
  const boundary = Buffer.alloc(1024 * 1024 - 1, 65)
  const bytes = Buffer.concat([boundary, Buffer.from("🗿 notes")])
  assert.equal((await upload("incomplete.md", bytes.subarray(0, boundary.length + 2))).statusCode, 400)
  for (const name of ["../hello.txt", "photo.png", "file.zip", "payload.exe"]) {
    assert.equal((await upload(name, bytes)).statusCode, 400)
  }
  assert.equal((await upload("test.txt", Buffer.from([0xff, 0]))).statusCode, 400)
  const first = await upload("notes.md", bytes)
  assert.equal(first.statusCode, 201)
  const { id } = first.json()
  const zip = Buffer.alloc(20 * 1024 * 1024 + 1)
  zip.write("PK\x03\x04")
  const large = await upload("archive.zip", zip)
  assert.equal(large.statusCode, 201)
  assert.equal(large.json().size, zip.length)
  const removed = large.json().id
  await app.inject({ method: "DELETE", url: `/api/uploads/${removed}`, headers: owner })
  await app.inject({ method: "DELETE", url: `/api/uploads/${id}`, headers: auth("other") })
  const session = await orchestrator.createSession({ userId: "owner" })
  const download = (headers = owner) => app.inject({ url: `/api/sessions/${session.id}/uploads/${id}`, headers })
  assert.equal((await download()).statusCode, 404)
  const run = await store.createRun({
    id: randomUUID(), sessionId: session.id, operationKey: randomUUID(), status: "running", prompt: "read",
    harnessId: session.harnessId, modelId: session.modelId, startedAt: new Date().toISOString(),
    writerEpoch: 1, sandboxId: null, traceId: null, error: null, finishedAt: null,
  })
  await assert.rejects(store.uploads.claim(session, run.id, [id, removed]), /unavailable/)
  await store.uploads.claim(session, run.id, [id])
  assert.equal((await download(auth("other"))).statusCode, 404)
  assert.equal((await app.inject({ url: `/api/sessions/${session.id}/uploads/${id}` })).statusCode, 401)
  const file = await download()
  assert.deepEqual(file.rawPayload, bytes)
  assert.equal(Number(file.headers["content-length"]), bytes.length)
  assert.equal(file.headers["x-content-type-options"], "nosniff")
  assert.match(String(file.headers["content-disposition"]), /^attachment/)
  const read = (token: string) => app.inject({
    method: "POST", url: "/api/internal/uploads", payload: { runId: run.id, id }, headers: { authorization: `Bearer ${token}` },
  })
  const token = uploadToken(config, run.id)
  assert.equal((await read(uploadToken(config, "another"))).statusCode, 401)
  assert.deepEqual((await read(token)).rawPayload, bytes)
  await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
  assert.equal((await read(token)).statusCode, 403)
})

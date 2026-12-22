import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { EventEmitter, once } from "node:events"
import { createServer as createStandIn, request as post } from "node:http"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { MAX_UPLOAD_BYTES, UPLOAD_CONTENT_TYPE, uploadOwner } from "@moyai/shared"
import { signSessionToken } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { PostgresStore } from "../db/store.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { uploadToken } from "../runtime/delegation-access.js"
import { DISABLED_HARNESSES_KEY } from "../harness-policy.js"

const env = { MOYAI_AUTH_MODE: "local", MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false" }
const config = loadConfig(env)
Object.assign(process.env, { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" })
function auth(id: string) {
  const token = signSessionToken({ id, name: id, email: `${id}@example.test`, role: "member", teamId: null }, config.sessionSecret)
  return { authorization: `Bearer ${token}` }
}

test("an upload retry returns its existing session and run after its harness is disabled", async t => {
  const { app, store, close } = await createServer({ config, sandboxes: new WarmEndpointPoolProvider([]) })
  t.after(close)
  const headers = auth(randomUUID())
  const uploaded = await app.inject({
    method: "POST", url: "/api/uploads?name=notes.md", payload: Buffer.from("notes"),
    headers: { ...headers, "content-type": UPLOAD_CONTENT_TYPE },
  })
  assert.equal(uploaded.statusCode, 201, uploaded.body)
  const payload = { operationKey: randomUUID(), harnessId: "codex", prompt: "Read the notes", uploadIds: [uploaded.json().id] }
  const send = (change: Partial<typeof payload> = {}) => app.inject({
    method: "POST", url: "/api/sessions", payload: { ...payload, ...change }, headers,
  })
  const first = await send()
  assert.equal(first.statusCode, 201, first.body)
  const { session, run } = first.json()
  await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ["codex"] })
  const retry = await send()
  assert.equal(retry.statusCode, 201, retry.body)
  assert.deepEqual([retry.json().session.id, retry.json().run.id], [session.id, run.id])
  assert.equal((await send({ prompt: "A different prompt" })).statusCode, 409)
  const fresh = await send({ operationKey: randomUUID() })
  assert.equal(fresh.statusCode, 400, fresh.body)
  assert.match(fresh.json().error, /disabled by an administrator/)
  assert.equal((await store.listSessions()).length, 1)
})

for (const backend of ["memory", "postgres", "bucket"]) test(`${backend} uploads drafts, then binds them to the sent turn and its transcript`, async t => {
  const database = process.env.MOYAI_TEST_DATABASE_URL
  if (backend !== "memory" && !database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
  // Stands in for S3: keeps what is put at a path with a declared length, returns it and deletes it.
  const objects = new Map<string, Buffer>()
  let refusing = false
  const s3 = createStandIn((request, response) => {
    if (refusing) return response.writeHead(403).end()
    const parts: Buffer[] = []
    request.on("data", part => parts.push(part)).on("end", () => {
      const path = request.url!.split("?")[0]
      if (request.method === "PUT" && request.headers["content-length"]) objects.set(path, Buffer.concat(parts))
      if (request.method === "DELETE") objects.delete(path)
      response.writeHead(request.method !== "GET" || objects.has(path) ? 200 : 404).end(request.method === "GET" ? objects.get(path) : undefined)
    })
  }).listen(0)
  t.after(() => s3.close())
  await once(s3, "listening")
  const stored = (id: string) => objects.has(`/files/uploads/${id}`)
  const sandboxes = new WarmEndpointPoolProvider([])
  const { app, store, close } = await createServer({
    config: backend !== "bucket" ? config : loadConfig({
      ...env, MOYAI_CHECKPOINT_STORAGE: "s3", MOYAI_S3_BUCKET: "files", MOYAI_S3_ENDPOINT: `http://127.0.0.1:${(s3.address() as AddressInfo).port}`,
    }),
    sandboxes, store: backend === "memory" ? undefined : new PostgresStore(database!),
  })
  t.after(close)
  const user = { id: randomUUID(), teamId: null }
  const owner = auth(user.id)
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
  for (const previous of [{ ...user, id: randomUUID() }, { ...user, teamId: "other" }]) {
    const changed = await upload("notes.md", bytes, { ...owner, "x-moyai-upload-owner": uploadOwner(previous) })
    assert.equal(changed.statusCode, 409)
    assert.equal(changed.json().unavailableUploadIds, undefined)
  }
  const saved = await upload("notes.md", bytes, { ...owner, "x-moyai-upload-owner": uploadOwner(user) })
  assert.equal(saved.statusCode, 201, saved.body)
  const { id } = saved.json()
  // With a bucket the bytes are kept there. A refused or removed file leaves nothing behind.
  assert.deepEqual([...objects.keys()], backend === "bucket" ? [`/files/uploads/${id}`] : [])
  // A send that fails on one file keeps the others for its retry, and leaves no empty chat.
  const missing = randomUUID()
  const rejected = await send([removed, id, missing])
  assert.equal(rejected.statusCode, 409)
  assert.deepEqual(rejected.json().unavailableUploadIds, [removed, missing])
  assert.deepEqual((await app.inject({ url: "/api/sessions", headers: owner })).json().sessions, [])
  const denied = await send([id], "read", auth("other"))
  assert.equal(denied.statusCode, 409)
  assert.deepEqual(denied.json().unavailableUploadIds, [id])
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
  const conflict = await send([id], "changed")
  assert.equal(conflict.statusCode, 409)
  assert.equal(conflict.json().unavailableUploadIds, undefined)
  // Files left unsent never block a new one: the 25th to load replaces the oldest. A rejected file replaces nothing.
  const crowd = auth(randomUUID())
  const left: string[] = []
  for (let i = 0; i < 25; i++) left.push((await upload("a.png", Buffer.from("89504e470d0a1a0a", "hex"), crowd)).json().id)
  assert.equal((await upload("a.png", Buffer.from("a"), crowd)).statusCode, 400)
  assert.equal((await send([left[0]], "read", crowd)).statusCode, 409)
  assert.deepEqual([left[0], left[24]].map(stored), [false, backend === "bucket"])
  const allocating = new EventEmitter()
  let releaseAllocation!: () => void
  const allocationGate = new Promise<void>(resolve => { releaseAllocation = resolve })
  const allocate = sandboxes.allocate.bind(sandboxes)
  if (store instanceof PostgresStore) t.mock.method(sandboxes, "allocate", async (...args: Parameters<typeof allocate>) => {
    if (args[0] !== session.id) {
      allocating.emit("started", args[0])
      await allocationGate
    }
    return allocate(...args)
  })
  const allocationStarted = store instanceof PostgresStore ? once(allocating, "started", { signal: AbortSignal.timeout(5000) }) : undefined
  try {
    const shown = (await send([left[1], left[24]], "read", crowd)).json()
    const show = (id: string) => app.inject({ url: `/api/sessions/${shown.session?.id}/uploads/${id}?seq=${shown.event?.seq}`, headers: crowd })
    // A picture is recognised by its first bytes. One whose bytes left the bucket fails, and is not served empty.
    assert.equal((await show(left[24])).headers["content-type"], "image/png")
    if (objects.delete(`/files/uploads/${left[1]}`)) assert.deepEqual(await show(left[1]).then(gone => [gone.statusCode, gone.json().error]), [500, "Attachment storage failed (404)."])
    if (store instanceof PostgresStore) {
      assert.deepEqual(await allocationStarted, [shown.session.id])
      // A chat deleted while a Send is attaching one more file takes that file's bytes with it.
      const sending = await store.withSession(shown.session.id, async (tx, chat) => {
        await tx.attachments.claim(chat, [left[3]])
        const deleted = store.deleteSession(chat.id)
        await delay(200)
        return { deleted }
      })
      await sending.deleted
      releaseAllocation()
      assert.equal(stored(left[3]), false)
    }
  } finally {
    releaseAllocation()
  }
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
  if (backend === "bucket") {
    // The bucket refuses a file the browser is still sending. The browser can finish sending and read the reason.
    refusing = true
    const address = await app.listen({ port: 0, host: "127.0.0.1" })
    const sending = post(`${address}/api/uploads?name=slow.zip`, {
      method: "POST", headers: { ...owner, "content-type": UPLOAD_CONTENT_TYPE, "content-length": 32 * 1024 * 1024 },
    })
    for (const piece of [Buffer.concat([Buffer.from("504b0304", "hex"), Buffer.alloc(65532)]), Buffer.alloc(65536)]) {
      sending.write(piece)
      await delay(100)
    }
    sending.end(Buffer.alloc(32 * 1024 * 1024 - 131072))
    await once(sending, "finish", { signal: AbortSignal.timeout(5000) })
    refusing = false
  }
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
  assert.equal(stored(id), false)
  assert.equal((await send([id], "read", owner, randomUUID())).statusCode, 409)
})

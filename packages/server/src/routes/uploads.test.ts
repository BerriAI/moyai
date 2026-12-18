import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer as createStandIn } from "node:http"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import { signSessionToken } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { PostgresStore } from "../db/store.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { uploadToken } from "../runtime/delegation-access.js"

const env = { MOYAI_AUTH_MODE: "local", MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false" }
const config = loadConfig(env)
Object.assign(process.env, { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" })
function auth(id: string) {
  const token = signSessionToken({ id, name: id, email: `${id}@example.test`, role: "member", teamId: null }, config.sessionSecret)
  return { authorization: `Bearer ${token}` }
}

function multipartBody(payload: Record<string, unknown>, files: Array<{ name: string; data: Buffer }>) {
  const boundary = `----moyai-${randomUUID()}`
  const parts: Buffer[] = [
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="payload"\r\n\r\n${JSON.stringify(payload)}\r\n`),
  ]
  for (const file of files) {
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      file.data,
      Buffer.from("\r\n"),
    )
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`))
  return {
    payload: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  }
}

for (const backend of ["memory", "postgres", "bucket"]) test(`${backend} attaches multipart files on send, serves downloads and runner reads, and cleans up on delete`, async t => {
  const database = process.env.MOYAI_TEST_DATABASE_URL
  if (backend !== "memory" && !database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
  const objects = new Map<string, Buffer>()
  const s3 = createStandIn((request, response) => {
    const parts: Buffer[] = []
    request.on("data", part => parts.push(part)).on("end", () => {
      const path = request.url!.split("?")[0]
      if (request.method === "PUT") objects.set(path, Buffer.concat(parts))
      if (request.method === "DELETE") objects.delete(path)
      response.writeHead(request.method !== "GET" || objects.has(path) ? 200 : 404).end(request.method === "GET" ? objects.get(path) : undefined)
    })
  }).listen(0)
  t.after(() => s3.close())
  await once(s3, "listening")
  const stored = (id: string) => objects.has(`/files/uploads/${id}`)
  const { app, store, close } = await createServer({
    config: backend !== "bucket" ? config : loadConfig({
      ...env, MOYAI_CHECKPOINT_STORAGE: "s3", MOYAI_S3_BUCKET: "files", MOYAI_S3_ENDPOINT: `http://127.0.0.1:${(s3.address() as AddressInfo).port}`,
    }),
    sandboxes: new WarmEndpointPoolProvider([]), store: backend === "memory" ? undefined : new PostgresStore(database!),
  })
  t.after(close)
  const owner = auth(randomUUID())
  const postMultipart = (url: string, body: Record<string, unknown>, files: Array<{ name: string; data: Buffer }>, headers = owner) => {
    const form = multipartBody(body, files)
    return app.inject({ method: "POST", url, payload: form.payload, headers: { ...headers, "content-type": form.contentType } })
  }

  const bytes = Buffer.concat([Buffer.alloc(1024 * 1024 - 1, 65), Buffer.from("🗿 notes")])
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")

  // Invalid files are rejected before creating a session.
  assert.equal((await postMultipart("/api/sessions", { prompt: "read" }, [{ name: "incomplete.md", data: bytes.subarray(0, 1024 * 1024) }])).statusCode, 400)
  for (const name of ["photo.png", "file.zip", "payload.exe"]) {
    assert.equal((await postMultipart("/api/sessions", { prompt: "read" }, [{ name, data: bytes }])).statusCode, 400)
  }
  assert.equal((await postMultipart("/api/sessions", {}, [{ name: "notes.md", data: bytes }])).statusCode, 400)
  assert.deepEqual([...objects.keys()], [])

  // Send a new session with both a document and an image.
  const first = await postMultipart("/api/sessions", { prompt: "read", operationKey: randomUUID() }, [
    { name: "notes.md", data: bytes },
    { name: "shot.png", data: png },
  ])
  assert.equal(first.statusCode, 201, first.body)
  const { session, event, run } = first.json()
  assert.equal(event.payload.uploads.length, 2)
  const [doc, img] = event.payload.uploads as Array<{ id: string; name: string; size: number }>
  assert.equal(doc.name, "notes.md")
  assert.equal(doc.size, bytes.length)
  assert.equal(img.name, "shot.png")
  assert.equal(stored(doc.id), backend === "bucket")
  assert.equal(stored(img.id), backend === "bucket")

  // Session downloads check ownership and headers.
  const docUrl = `/api/sessions/${session.id}/uploads/${doc.id}?seq=${event.seq}`
  const imgUrl = `/api/sessions/${session.id}/uploads/${img.id}?seq=${event.seq}`
  assert.equal((await app.inject({ url: docUrl, headers: auth("other") })).statusCode, 404)
  assert.equal((await app.inject({ url: docUrl })).statusCode, 401)
  const downloaded = await app.inject({ url: docUrl, headers: owner })
  assert.deepEqual(downloaded.rawPayload, bytes)
  assert.equal(Number(downloaded.headers["content-length"]), bytes.length)
  assert.equal(downloaded.headers["x-content-type-options"], "nosniff")
  assert.match(String(downloaded.headers["content-disposition"]), /^attachment/)
  assert.equal((await app.inject({ url: imgUrl, headers: owner })).headers["content-type"], "image/png")

  // Runner fetches bytes using a run-scoped HMAC token while the run is active.
  await store.updateRun(run.id, { status: "running", finishedAt: null })
  const read = (token: string) => app.inject({
    method: "POST", url: "/api/internal/uploads", payload: { runId: run.id, id: doc.id }, headers: { authorization: `Bearer ${token}` },
  })
  const token = uploadToken(config, run.id)
  assert.equal((await read(uploadToken(config, "another"))).statusCode, 401)
  assert.deepEqual((await read(token)).rawPayload, bytes)
  await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
  assert.equal((await read(token)).statusCode, 403)

  // Follow-up message and bot delegation accept multipart files too.
  const followup = await postMultipart(`/api/sessions/${session.id}/messages`, { content: "follow up" }, [{ name: "extra.md", data: Buffer.from("hi") }])
  assert.equal(followup.statusCode, 202, followup.body)
  const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Reader" }, headers: owner })).json().bot
  const delegated = await postMultipart(`/api/bots/${bot.id}/delegate`, { prompt: "read", operationKey: randomUUID() }, [{ name: "shot.png", data: png }])
  assert.equal(delegated.statusCode, 201, delegated.body)

  // Forks retain their files after the original session is deleted; deleting both cleans up S3.
  const fork = await store.createSession({ ...session, id: randomUUID(), latestEventSeq: 0 })
  await store.copyTranscript((await store.getSession(session.id))!, fork.id, ["user_message"], "Codex")
  await store.deleteSession(session.id)
  const copied = await app.inject({ url: `/api/sessions/${fork.id}/uploads/${doc.id}?seq=1`, headers: owner })
  assert.deepEqual(copied.rawPayload, bytes)
  await store.deleteSession(fork.id)
  assert.equal(stored(doc.id), false)
  assert.equal(stored(img.id), false)
})

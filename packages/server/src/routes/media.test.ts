import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import { test } from "node:test"
import pg from "pg"
import { SessionSchema } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { PostgresStore } from "../db/store.js"
import { MEDIA_CHUNK_BYTES } from "../db/media.js"
import { publicationToken } from "../runtime/delegation-access.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"

const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("png body")])
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.from("0123456789abcdef")])

function upload(metadata: object, bytes: Buffer) {
  const prefix = Buffer.from(JSON.stringify(metadata))
  return {
    payload: Buffer.concat([prefix, bytes]),
    headers: { "content-type": "application/vnd.moyai.media", "x-moyai-upload-length": String(prefix.length) },
  }
}

test("send_file media is stored once per request, served to the owner with byte ranges, and sniffed from bytes", { timeout: 15000 }, async t => {
  const origin = "https://moyai.example.test"
  const secret = randomUUID()
  const config = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_AUTH_MODE: "proxy",
    MOYAI_AUTH_PROXY_SECRET: secret, MOYAI_PUBLIC_URL: origin,
  })
  const server = await createServer({ config, sandboxes: new WarmEndpointPoolProvider([]) })
  t.after(() => server.close())
  const owner = { origin, "x-moyai-auth-secret": secret, "x-moyai-user-email": "owner@example.test" }
  const other = { ...owner, "x-moyai-user-email": "other@example.test" }
  const created = await server.app.inject({ method: "POST", url: "/api/sessions", headers: owner, payload: { title: "Make a chart" } })
  assert.equal(created.statusCode, 201, created.body)
  const { session: { id } } = created.json()
  const session = await server.store.updateSession(id, { sandboxId: "sandbox", writerEpoch: 1 })
  assert.ok(session)
  const run = await server.store.createRun({
    id: randomUUID(), sessionId: id, initiatorUserId: session.userId, initiatorSource: "web",
    operationKey: randomUUID(), startedAt: new Date().toISOString(), finishedAt: null, status: "running",
    prompt: "Make a chart", harnessId: session.harnessId, modelId: session.modelId,
    sandboxId: session.sandboxId, writerEpoch: session.writerEpoch, traceId: null, error: null,
  })
  const url = `/api/internal/publications/${run.id}/media`
  const authorization = `Bearer ${publicationToken(config, run.id, 1)}`
  const send = (metadata: object, bytes: Buffer, auth = authorization) => {
    const body = upload(metadata, bytes)
    return server.app.inject({ method: "POST", url, payload: body.payload, headers: { ...body.headers, authorization: auth } })
  }
  const meta = { writerEpoch: 1, requestKey: "1", filename: "chart.png", text: "Weekly signups" }

  assert.equal((await send(meta, png, "Bearer wrong")).statusCode, 401)
  assert.equal((await send({ ...meta, writerEpoch: 2 }, png)).statusCode, 401)
  assert.equal((await send({ ...meta, requestKey: "2" }, Buffer.from("<svg onload=alert(1)>"))).statusCode, 415)
  // A QuickTime brand is not a browser video, whatever the name says.
  const mov = Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from("ftypqt  "), Buffer.alloc(8)])
  assert.equal((await send({ ...meta, requestKey: "3", filename: "clip.mp4" }, mov)).statusCode, 415)
  const large = Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024)])
  assert.equal((await send({ ...meta, requestKey: "4" }, large)).statusCode, 413)

  const shared = await send(meta, png)
  assert.equal(shared.statusCode, 201, shared.body)
  const { name, kind } = shared.json()
  assert.equal(kind, "image")
  assert.match(name, /^[a-f0-9-]{36}\.png$/)
  // A retried tool call shows the file once.
  const retried = await send(meta, png)
  assert.equal(retried.statusCode, 200)
  assert.equal(retried.json().name, name)
  const events = (await server.store.listEvents(id)).filter(event => event.kind === "shared_file")
  assert.deepEqual(events.map(event => event.payload), [
    { name, kind: "image", mimeType: "image/png", size: png.length, filename: "chart.png", text: "Weekly signups" },
  ])

  // A save whose chat event never landed (a crash between the two) is finished by the retry, not reported as done.
  const orphan = await server.store.media.save({
    sessionId: id, requestKey: `${run.id}:orphan`, name: `${randomUUID()}.png`, mimeType: "image/png", size: png.length,
    signal: new AbortController().signal, read: async () => Readable.from([png]),
  })
  assert.equal(orphan.published, false)
  const finished = await send({ ...meta, requestKey: "orphan" }, png)
  assert.equal(finished.statusCode, 200)
  assert.equal(finished.json().name, orphan.media.name)
  const shown = (await server.store.listEvents(id)).filter(event => event.kind === "shared_file").map(event => event.payload.name)
  assert.deepEqual(shown, [name, orphan.media.name])
  assert.equal((await send({ ...meta, requestKey: "orphan" }, png)).statusCode, 200)
  assert.equal((await server.store.listEvents(id)).filter(event => event.kind === "shared_file").length, 2)

  // Overlapping uploads keep every file, and the same request cannot save twice while it is still arriving.
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const slow = async function* () { yield png.subarray(0, 4); await gate; yield png.subarray(4) }
  const saving = (requestKey: string, file = `${randomUUID()}.png`) => server.store.media.save({
    sessionId: id, requestKey, name: file, mimeType: "image/png", size: png.length,
    signal: new AbortController().signal, read: async () => Readable.from(slow()),
  })
  const first = saving("overlap:1"), second = saving("overlap:2")
  await assert.rejects(saving("overlap:1"), (error: { statusCode?: number }) => error.statusCode === 409)
  release()
  const [one, two] = await Promise.all([first, second])
  assert.ok(await server.store.media.get(id, one.media.name))
  assert.ok(await server.store.media.get(id, two.media.name))

  // The largest caption the schema allows fits in the upload prefix.
  const caption = "图".repeat(4000)
  const captioned = await send({ ...meta, requestKey: "caption", text: caption }, png)
  assert.equal(captioned.statusCode, 201, captioned.body)

  const mediaUrl = `/api/sessions/${id}/media/${name}`
  assert.equal((await server.app.inject({ url: mediaUrl, headers: other })).statusCode, 404)
  assert.equal((await server.app.inject({ url: mediaUrl, headers: { ...owner, "sec-fetch-site": "cross-site" } })).statusCode, 404)
  const image = await server.app.inject({ url: mediaUrl, headers: owner })
  assert.equal(image.statusCode, 200)
  assert.equal(image.headers["content-type"], "image/png")
  assert.equal(image.headers["x-content-type-options"], "nosniff")
  assert.equal(image.headers["cache-control"], "private, no-store")
  assert.deepEqual(image.rawPayload, png)

  const video = await send({ ...meta, requestKey: "5", filename: "demo.mp4", text: undefined }, mp4)
  assert.equal(video.statusCode, 201, video.body)
  assert.equal(video.json().kind, "video")
  const videoUrl = `/api/sessions/${id}/media/${video.json().name}`
  const head = await server.app.inject({ method: "HEAD", url: videoUrl, headers: owner })
  assert.equal(head.statusCode, 200)
  assert.equal(head.headers["accept-ranges"], "bytes")
  assert.equal(head.headers["content-length"], String(mp4.length))
  assert.equal(head.headers["content-type"], "video/mp4")
  const part = await server.app.inject({ url: videoUrl, headers: { ...owner, range: "bytes=4-11" } })
  assert.equal(part.statusCode, 206)
  assert.equal(part.headers["content-range"], `bytes 4-11/${mp4.length}`)
  assert.equal(part.body, "ftypisom")
  const tail = await server.app.inject({ url: videoUrl, headers: { ...owner, range: "bytes=-4" } })
  assert.equal(tail.statusCode, 206)
  assert.equal(tail.body, "cdef")
  const outside = await server.app.inject({ url: videoUrl, headers: { ...owner, range: `bytes=${mp4.length}-` } })
  assert.equal(outside.statusCode, 416)
  assert.equal(outside.headers["content-range"], `bytes */${mp4.length}`)

  // A finished run can no longer post into the chat.
  await server.store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
  assert.equal((await send({ ...meta, requestKey: "6" }, png)).statusCode, 403)
})

test("PostgreSQL media reads only the chunks a range overlaps, survives forks, and goes with its session", async t => {
  const database = process.env.MOYAI_TEST_DATABASE_URL
  if (!database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
  const pool = new pg.Pool({ connectionString: database })
  const store = new PostgresStore(pool)
  t.after(() => store.close())
  await store.init()
  const now = new Date().toISOString()
  const newSession = (title: string) => store.createSession(SessionSchema.parse({
    id: randomUUID(), userId: "media-owner", title, harnessId: "codex", modelId: "test", blueprintId: "test",
    writerEpoch: 1, status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  const session = await newSession("Media")
  const size = MEDIA_CHUNK_BYTES * 2 + 10
  const bytes = Buffer.alloc(size, 0)
  for (let at = 0; at < size; at++) bytes[at] = at % 251
  const name = `${randomUUID()}.mp4`
  const pieces = [bytes.subarray(0, 1000), bytes.subarray(1000, MEDIA_CHUNK_BYTES + 7), bytes.subarray(MEDIA_CHUNK_BYTES + 7)]
  const saved = await store.media.save({
    sessionId: session.id, requestKey: "run:1", name, mimeType: "video/mp4", size,
    signal: new AbortController().signal, read: async () => Readable.from(pieces),
  })
  assert.equal(saved.created, true)
  const { rows } = await pool.query<{ length: number }>(
    "SELECT length(data) AS length FROM session_media_chunks JOIN session_media USING (storage_id) WHERE name = $1 ORDER BY seq", [name])
  assert.deepEqual(rows.map(row => row.length), [MEDIA_CHUNK_BYTES, MEDIA_CHUNK_BYTES, 10])
  const read = async (sessionId: string, start: number, end: number) => {
    const body = await store.media.read(sessionId, name, start, end)
    assert.ok(body)
    const parts: Buffer[] = []
    for await (const part of body) parts.push(part)
    return Buffer.concat(parts)
  }
  assert.deepEqual(await read(session.id, MEDIA_CHUNK_BYTES - 3, MEDIA_CHUNK_BYTES + 2), bytes.subarray(MEDIA_CHUNK_BYTES - 3, MEDIA_CHUNK_BYTES + 3))
  assert.deepEqual(await read(session.id, size - 5, size - 1), bytes.subarray(size - 5))
  const again = () => store.media.save({
    sessionId: session.id, requestKey: "run:1", name: `${randomUUID()}.mp4`, mimeType: "video/mp4", size,
    signal: new AbortController().signal, read: async () => Readable.from([bytes]),
  })
  assert.deepEqual(await again(), { media: { name, mimeType: "video/mp4", size }, created: false, published: false })
  await store.media.markPublished(session.id, name)
  assert.equal((await again()).published, true)

  const fork = await newSession("Fork")
  await store.appendEvent(session.id, null, "shared_file", { name })
  const source = await store.getSession(session.id)
  assert.ok(source)
  await store.copyTranscript(source, fork.id, ["shared_file"], "Claude")
  assert.deepEqual(await read(fork.id, 0, size - 1), bytes)
  await store.deleteSession(session.id)
  assert.equal(await store.media.get(session.id, name), undefined)
  assert.deepEqual(await read(fork.id, 0, 9), bytes.subarray(0, 10))
  await store.deleteSession(fork.id)
})

test("PostgreSQL recovery of an abandoned save removes the object the crashed save left in the bucket", async t => {
  const database = process.env.MOYAI_TEST_DATABASE_URL
  if (!database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
  const pool = new pg.Pool({ connectionString: database })
  const store = new PostgresStore(pool)
  t.after(() => store.close())
  await store.init()
  const objects = new Map<string, Buffer>()
  store.media.bucket = {
    async put(id: string, _size: number, body: AsyncIterable<Buffer>) {
      const parts: Buffer[] = []
      for await (const part of body) parts.push(part)
      objects.set(id, Buffer.concat(parts))
    },
    async remove(id: string) { objects.delete(id) },
  } as never
  const now = new Date().toISOString()
  const session = await store.createSession(SessionSchema.parse({
    id: randomUUID(), userId: "media-owner", title: "Abandoned", harnessId: "codex", modelId: "test", blueprintId: "test",
    writerEpoch: 1, status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  const stale = randomUUID()
  objects.set(`media-${stale}`, Buffer.from("partial"))
  await pool.query(`INSERT INTO session_media (blob_id, session_id, name, request_key, mime_type, size, created_at)
    VALUES ($1, $2, $3, 'run:1', 'image/png', 7, now() - interval '10 minutes')`, [stale, session.id, `${randomUUID()}.png`])
  const saved = await store.media.save({
    sessionId: session.id, requestKey: "run:1", name: `${randomUUID()}.png`, mimeType: "image/png", size: 3,
    signal: new AbortController().signal, read: async () => Readable.from([Buffer.from("png")]),
  })
  assert.equal(saved.created, true)
  assert.equal(objects.has(`media-${stale}`), false)
  assert.deepEqual([...objects.values()], [Buffer.from("png")])
  await store.deleteSession(session.id)
})

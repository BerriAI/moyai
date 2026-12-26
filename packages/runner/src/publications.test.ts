import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Readable } from "node:stream"
import { buffer } from "node:stream/consumers"
import { test } from "node:test"
import Fastify from "fastify"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { Secret, type RunnerTurnRequest } from "@moyai/shared"
import { registerPublications } from "./publications.js"

const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(256 * 1024, 7)])

test("send_file streams workspace images and videos to the run's chat, and leaves other files to attach_file", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "moyai-publications-"))
  const api = Fastify()
  const runner = Fastify()
  const uploads: { metadata: Record<string, unknown>; bytes: Buffer; headers: Record<string, unknown> }[] = []
  let status = 201
  api.addContentTypeParser("application/vnd.moyai.media", (_, stream, done) => done(null, stream))
  api.post("/api/internal/publications/:runId/media", async (request, reply) => {
    assert.equal((request.params as { runId: string }).runId, "run-1")
    const length = Number(request.headers["x-moyai-upload-length"])
    const body = await buffer(request.body as Readable)
    uploads.push({ metadata: JSON.parse(body.subarray(0, length).toString()), bytes: body.subarray(length), headers: request.headers })
    return reply.code(status).send({ name: "x.png", kind: "image" })
  })
  const published: { authorization?: string; kind: string }[] = []
  api.post("/api/internal/publications/:runId", async (request, reply) => {
    published.push({ authorization: request.headers.authorization, kind: (request.body as { kind: string }).kind })
    return reply.code(request.headers.authorization === "Bearer grant" ? 201 : 401).send()
  })
  const url = await api.listen({ port: 0, host: "localhost" })
  const previous = process.env.MOYAI_INTERNAL_URL
  process.env.MOYAI_INTERNAL_URL = url
  const publications = registerPublications(runner, workspace)
  await runner.listen({ port: 0, host: "localhost" })
  t.after(async () => {
    process.env.MOYAI_INTERNAL_URL = previous
    await publications.end()
    await Promise.all([api.close(), runner.close()])
    await rm(workspace, { recursive: true, force: true })
  })
  await writeFile(join(workspace, "chart.png"), png)
  await writeFile(join(workspace, "notes.md"), "# notes")
  await writeFile(join(workspace, "fake.png"), "<svg onload=alert(1)>")

  const turn = { runId: "run-1", writerEpoch: 3, publication: { token: new Secret("grant"), previewsEnabled: true, previewKey: new Secret("preview") } } as RunnerTurnRequest
  const connect = async (options?: { slackFiles?: boolean }) => {
    const abort = new AbortController()
    const local = publications.begin(turn, abort.signal, options)!
    const client = new Client({ name: "example", version: "1" })
    await client.connect(new StreamableHTTPClientTransport(new URL(local.url),
      { requestInit: { headers: { authorization: "Bearer " + local.token } } }))
    return { client, abort }
  }

  const slack = await connect({ slackFiles: true })
  // In a Slack-linked turn, Slack's send_file shows media in both places.
  assert.deepEqual((await slack.client.listTools()).tools.map(tool => tool.name), ["attach_file", "publish_preview"])
  await slack.client.close()
  await publications.end()

  const { client } = await connect()
  t.after(() => client.close())
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["attach_file", "send_file", "publish_preview"])
  const attached = await client.callTool({ name: "attach_file", arguments: { path: "notes.md" } })
  assert.equal(attached.isError, false, JSON.stringify(attached))
  const preview = await client.callTool({ name: "publish_preview", arguments: { name: "App", port: 3000 } })
  assert.equal(preview.isError, false, JSON.stringify(preview))
  assert.deepEqual(published, [{ authorization: "Bearer grant", kind: "artifact" }, { authorization: "Bearer grant", kind: "preview" }])
  const call = (args: object) => client.callTool({ name: "send_file", arguments: { ...args } })
  const shown = await call({ path: "chart.png", text: "Weekly signups" })
  assert.equal(shown.isError, false, JSON.stringify(shown))
  assert.match(JSON.stringify(shown), /inline in the Moyai chat as an image/)
  assert.equal(uploads.length, 1)
  const [upload] = uploads
  assert.deepEqual(upload.bytes, png)
  assert.equal(upload.headers.authorization, "Bearer grant")
  assert.equal(upload.headers["content-type"], "application/vnd.moyai.media")
  assert.equal(upload.metadata.writerEpoch, 3)
  assert.equal(upload.metadata.filename, "chart.png")
  assert.equal(upload.metadata.text, "Weekly signups")
  assert.equal(typeof upload.metadata.requestKey, "string")

  for (const path of ["notes.md", "fake.png"]) {
    const refused = await call({ path })
    assert.equal(refused.isError, true)
    assert.match(JSON.stringify(refused), /attach_file/)
  }
  for (const path of [".hidden.png", "../outside.png", "missing.png"]) {
    assert.equal((await call({ path })).isError, true)
  }
  // Nothing but the real image reached the server.
  assert.equal(uploads.length, 1)

  status = 409
  const unconfirmed = await call({ path: "chart.png" })
  assert.equal(unconfirmed.isError, true)
  assert.match(JSON.stringify(unconfirmed), /did not accept/)

  status = 201
  assert.deepEqual(await publications.shareMedia("chart.png", "file:7", undefined, AbortSignal.timeout(5000)), { ok: true, kind: "image" })
  assert.equal(uploads.at(-1)?.metadata.requestKey, "file:7")
  const uploadsBeforeLongCaption = uploads.length
  assert.deepEqual(await publications.shareMedia("chart.png", "file:7b", "x".repeat(4001), AbortSignal.timeout(5000)),
    { ok: false, message: "Shorten the caption and try again.", reason: "invalid_metadata" })
  assert.equal(uploads.length, uploadsBeforeLongCaption)
  await publications.end()
  assert.deepEqual(await publications.shareMedia("chart.png", "file:8", undefined, AbortSignal.timeout(5000)),
    { ok: false, message: "Moyai chat is unavailable for this turn.", reason: "transfer_failed" })
})

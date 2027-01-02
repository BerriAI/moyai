import assert from "node:assert/strict"
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Readable } from "node:stream"
import { buffer } from "node:stream/consumers"
import { test } from "node:test"
import Fastify from "fastify"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { RunnerTurnRequest } from "@moyai/shared"
import { registerPublications } from "./publications.js"

const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(256 * 1024, 7)])

test("send_file streams workspace images and videos to the run's chat, and leaves other files to attach_file", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "moyai-publications-"))
  const api = Fastify()
  const runner = Fastify()
  const uploads: { metadata: Record<string, unknown>; bytes: Buffer; headers: Record<string, unknown> }[] = []
  let status = 201
  api.addContentTypeParser("application/vnd.moyai.media", (_, stream, done) => done(null, stream))
  const attachedUrl = "https://moyai.example.test/sessions/s-1#panel=artifact%3A7d0b6a52-3f0c-4f57-9d0a-0c3f3f1f9a11"
  let attachedBody: object | undefined = { id: "7d0b6a52-3f0c-4f57-9d0a-0c3f3f1f9a11", url: attachedUrl }
  api.post("/api/internal/publications/:runId", async (_, reply) => reply.code(201).send(attachedBody))
  api.post("/api/internal/publications/:runId/media", async (request, reply) => {
    assert.equal((request.params as { runId: string }).runId, "run-1")
    const length = Number(request.headers["x-moyai-upload-length"])
    const body = await buffer(request.body as Readable)
    uploads.push({ metadata: JSON.parse(body.subarray(0, length).toString()), bytes: body.subarray(length), headers: request.headers })
    return reply.code(status).send({ name: "x.png", kind: "image" })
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

  const turn = { runId: "run-1", writerEpoch: 3, publication: { token: "grant", previewsEnabled: false } } as RunnerTurnRequest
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
  assert.deepEqual((await slack.client.listTools()).tools.map(tool => tool.name), ["attach_file"])
  // The Slack reader gets nothing from attach_file, so its result points at the tool that does reach them.
  const slackAttached = ((await slack.client.callTool({ name: "attach_file", arguments: { path: "notes.md" } })).content as { text: string }[])[0].text
  assert.ok(slackAttached.includes(`Link: ${attachedUrl}`), slackAttached)
  assert.match(slackAttached, /reads in Slack, also upload the file there with send_file\./)
  await slack.client.close()
  await publications.end()

  const { client } = await connect()
  t.after(() => client.close())
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["attach_file", "send_file"])
  const call = (args: object) => client.callTool({ name: "send_file", arguments: { ...args } })
  // Each tool's schema states the accepted path form, so the model knows before its first call.
  for (const tool of (await client.listTools()).tools) {
    const described = (tool.inputSchema.properties?.path as { description?: string }).description ?? ""
    assert.match(described, /^Absolute path, or a path relative to the workspace root \(not the shell's current directory\)\..*chmod a\+r/)
    assert.equal(/desktop capture path/.test(described), tool.name === "send_file")
  }
  // attach_file names the path it tried, for a file that is missing and for one only its owner can read.
  const attach = async (path: string) =>
    ((await client.callTool({ name: "attach_file", arguments: { path } })).content as { text: string }[])[0].text
  const root = await realpath(workspace)
  assert.equal(await attach("qa/report.md"), `Moyai tool error: publication.unreadable\nFile not found at ${join(root, "qa", "report.md")}. ` +
    `Relative paths resolve against the workspace root (${root}), not the shell's current directory. Check that the file is saved there, then try again.`)
  if (process.getuid?.() !== 0) {
    await writeFile(join(workspace, "proxy.log"), "log")
    await chmod(join(workspace, "proxy.log"), 0)
    assert.equal(await attach(join(workspace, "proxy.log")), `Moyai tool error: publication.unreadable\nMoyai cannot read ${join(root, "proxy.log")}: ` +
      "the file or one of its directories is readable only by its owner. " +
      "Run chmod a+r on the file (and chmod a+rx on any private parent directory inside the workspace), then try again.")
  }
  // A path outside the workspace is refused with what does work: send_file for a saved capture, a workspace copy for the rest.
  const outside = `Moyai tool error: publication.invalid_path\nattach_file only takes a file inside the workspace (${workspace}). ` +
    "For a desktop capture saved in this sandbox, call send_file with its path. Copy any other file into the workspace first, then attach the copy."
  for (const path of ["/tmp/moyai-desktop-x/captures/clip.mp4", "../notes.md"]) assert.equal(await attach(path), outside)
  // A path that is inside the workspace but not a usable file path keeps the short refusal.
  for (const path of [workspace, "a\\b.md"]) assert.equal(await attach(path), "Moyai tool error: publication.invalid_path\nChoose a file inside the workspace.")
  // The result carries a link the reply can use, and says a Slack reader has only that link on this turn.
  const attached = await attach("notes.md")
  assert.ok(attached.startsWith(`Attached in the Moyai web chat only. Link: ${attachedUrl} It was not posted to Slack or any other chat app. Include this link in your reply`), attached)
  assert.match(attached, /reads in Slack, the file did not reach them and no Slack file tool is available on this turn, so the link is how they open it\./)
  assert.match(attached, /Never say a file is attached without the link/)
  assert.match((await client.listTools()).tools.find(tool => tool.name === "attach_file")!.description!, /The result gives a link to the attached file: include it in your reply/)
  // An older server, or a link that is not a web address, still attaches: the result then says where the file is.
  for (const body of [undefined, { id: "x", url: "javascript:alert(1)" }]) {
    attachedBody = body
    const unlinked = await attach("notes.md")
    assert.match(unlinked, /^Attached in the Moyai web chat only, in this session's side panel\. It was not posted to Slack/)
    assert.doesNotMatch(unlinked, /javascript|Link:|the link/)
    assert.match(unlinked, /no Slack file tool is available on this turn, so tell them to open this session in the Moyai web app\. Never tell them it is attached there\.$/)
  }
  const shown = await call({ path: "chart.png", text: "Weekly signups" })
  assert.equal(shown.isError, false, JSON.stringify(shown))
  assert.match(JSON.stringify(shown), /inline in the Moyai web chat only, as an image\. It was not posted to Slack/)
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

  // A refused grant is an auth failure, not a transfer failure.
  for (const refusedStatus of [401, 403]) {
    status = refusedStatus
    const refusedGrant = await call({ path: "chart.png" })
    assert.equal(refusedGrant.isError, true)
    assert.match(JSON.stringify(refusedGrant), /publication\.auth_failed/)
    assert.match(JSON.stringify(refusedGrant), /fresh turn/)
  }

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

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmod, link, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buffer } from "node:stream/consumers"
import type { Readable } from "node:stream"
import { test } from "node:test"
import Fastify from "fastify"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { TurnSteering } from "./steering.js"
import { attachmentErrorMessage, openAttachment, prepareInputs, saveAttachment } from "./attachments.js"
import { CaptureFiles } from "./computer/files.js"
import { registerSlackFiles } from "./slack-files.js"

test("attachments reject traversals, links, hidden state and unpublished captures", async t => {
  const folder = await mkdtemp(join(tmpdir(), "moyai-attachments-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const root = join(folder, "workspace")
  await mkdir(join(root, "report"), { recursive: true })
  await mkdir(join(root, ".agent"))
  const outside = join(folder, "outside")
  await writeFile(outside, "private")
  await writeFile(join(root, ".agent", "account"), "private")
  await symlink(outside, join(root, "link"))
  await symlink(folder, join(root, "nested"))
  await link(outside, join(root, "hardlink"))
  const captures = new CaptureFiles(join(folder, "captures"))
  const open = (path: string) => openAttachment(root, path, name => captures.readPath(name))
  for (const name of ["key.pem", "id.KEY", "my-credentials.json", "secrets.toml", "identity.p12"]) {
    await writeFile(join(root, "report", name), "private")
    await assert.rejects(open("report/" + name))
  }
  const clip = await captures.prepare("recording")
  await writeFile(clip.path, "video")
  for (const path of ["../outside", outside, ".agent/account", "link", "nested/outside", "hardlink", "report", clip.path]) {
    await assert.rejects(open(path))
  }
  clip.publish()
  const attachment = await open(clip.path)
  assert.equal(await attachment.handle.readFile("utf8"), "video")
  await attachment.handle.close()
  await rm(clip.path)
  await symlink(outside, clip.path)
  await assert.rejects(open(clip.path))

  const blocked = new Response("abort")
  await assert.rejects(saveAttachment(join(root, "missing"), blocked, new AbortController().signal))
  assert.equal(blocked.bodyUsed, true)
  const response = new Response("partial", { headers: { "content-length": "120" } })
  await assert.rejects(saveAttachment(root, response, new AbortController().signal), /Incomplete/)
  assert.equal((await readdir(root)).some(name => name.startsWith("slack-")), false)
})

test("each unreadable path says what was tried and how to fix it", async t => {
  const folder = await mkdtemp(join(tmpdir(), "moyai-unreadable-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const root = join(folder, "workspace")
  await mkdir(join(root, "evidence"), { recursive: true })
  await mkdir(join(root, "repo"))
  const outside = join(folder, "outside.png")
  await writeFile(outside, "private")
  await writeFile(join(root, "evidence", "proxy.log"), "log")
  const captures = new CaptureFiles(join(folder, "captures"))
  const open = (path: string) => openAttachment(root, path, name => captures.readPath(name))
  const message = (path: string) => open(path).then(
    async file => { await file.handle.close(); return "opened" }, error => attachmentErrorMessage(error))

  // Accepted: workspace-root-relative and absolute paths to a regular file, and a capture saved in this sandbox.
  assert.equal(await message("evidence/proxy.log"), "opened")
  assert.equal(await message(join(root, "evidence", "proxy.log")), "opened")
  const shot = await captures.save("screenshot", path => writeFile(path, "png"))
  assert.equal(await message(shot), "opened")

  // 1. Traversal, backslashes and control characters.
  for (const path of ["../outside.png", "evidence/../../outside.png", "evidence\\proxy.log", "evidence/proxy\n.log"]) {
    assert.match(await message(path), /cannot contain '\.\.', backslashes, or control characters/)
  }
  // 2. Outside the workspace: an arbitrary file, and a capture path from a sandbox that no longer exists
  // (what production sent: /tmp/moyai-desktop-<id>/captures/<uuid>.png after a restart).
  const stale = join(tmpdir(), "moyai-desktop-UFTco1", "captures", "f1d8bd66-61a2-4f23-b0ca-fb1990c83b93.png")
  for (const path of [outside, stale]) {
    const text = await message(path)
    assert.ok(text.includes(`outside the workspace (${root})`), text)
    assert.match(text, /lost when the sandbox restarts.*Take a new capture, or send a copy kept inside the workspace/)
  }
  // A capture that was deleted is gone the same way.
  await rm(shot)
  assert.match(await message(shot), /not a saved desktop capture in this sandbox/)
  // 3. Hidden, node_modules and secret-looking names.
  await mkdir(join(root, ".cache"))
  await writeFile(join(root, ".cache", "report.md"), "x")
  await writeFile(join(root, "evidence", "credentials.json"), "x")
  for (const path of [".cache/report.md", "evidence/credentials.json", "node_modules/pkg/index.js"]) {
    assert.match(await message(path), /Hidden files, node_modules, and secret\/credential filenames/)
  }
  // 4. Missing file. A path the model meant relative to its shell directory resolves against the workspace root.
  const missing = await message("qa/report.md")
  assert.ok(missing.includes(`File not found at ${join(await realpath(root), "qa", "report.md")}`), missing)
  assert.match(missing, /Relative paths resolve against the workspace root .*not the shell's current directory/)
  assert.match(await message(join(root, "evidence", "not-written-yet.log")), /^File not found at /)
  // 5. Owner-only file or directory. The runner is not the agent user, so mode 600 hides the file from it.
  // Root ignores file modes, so this half only runs unprivileged (the runner is unprivileged in production).
  if (process.getuid?.() !== 0) {
    await writeFile(join(root, "evidence", "mode000.log"), "log")
    await chmod(join(root, "evidence", "mode000.log"), 0)
    const unreadable = await message("evidence/mode000.log")
    assert.ok(unreadable.includes(`Moyai cannot read ${join(await realpath(root), "evidence", "mode000.log")}`), unreadable)
    assert.match(unreadable, /Run chmod a\+r on the file \(and chmod a\+rx on any private parent directory/)
    await mkdir(join(root, "private"))
    await writeFile(join(root, "private", "report.md"), "x")
    await chmod(join(root, "private"), 0)
    assert.match(await message("private/report.md"), /^Moyai cannot read .*readable only by its owner/)
    await chmod(join(root, "private"), 0o755)
  }
  // 6. Directories and other non-regular files.
  assert.match(await message("evidence"), /must be a regular file/)
  // 7. Symlinks, including one through a directory, and 8. hardlinks. Neither is followed out of the workspace.
  await symlink(outside, join(root, "link.png"))
  await symlink(folder, join(root, "nested"))
  await link(outside, join(root, "hardlink.png"))
  for (const path of ["link.png", "nested/outside.png", "hardlink.png"]) {
    assert.match(await message(path), /Symlinks and hardlinked files cannot be shared/)
  }
})

test("Slack file tools transfer exact bytes without exposing tokens, file contents or download URLs", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "moyai-slack-files-"))
  const api = Fastify()
  const runner = Fastify()
  const shared: [string, string, string | undefined][] = []
  const captures = new Map<string, { path: string; size: number }>()
  const files = registerSlackFiles(runner, workspace, async name => {
    const capture = captures.get(name)
    if (!capture) return undefined
    return { handle: await open(capture.path, "r"), size: capture.size }
  }, async (path, requestKey, text) => {
    shared.push([path, requestKey, text])
    return { ok: true, kind: "image" }
  })
  const bytes = Buffer.alloc(2 * 1024 * 1024, 19)
  const calls: unknown[] = []
  let status = 200
  let uploadError: string | undefined
  let denial: string | undefined
  api.addContentTypeParser("application/vnd.moyai.slack-file", (_, stream, done) => done(null, stream))
  api.post("/download", async (request, reply) => {
    assert.equal(request.headers.authorization, "Bearer example-turn")
    calls.push(request.body)
    return reply.header("x-moyai-extension", ".png").type("application/octet-stream").send(bytes)
  })
  api.post("/avatar", async (request, reply) => {
    assert.equal(request.headers.authorization, "Bearer example-turn")
    calls.push(request.body)
    if (status !== 200) return reply.code(status).send("private details")
    return reply.header("x-moyai-extension", ".jpg").type("image/jpeg").send(bytes)
  })
  api.post("/upload", async (request, reply) => {
    assert.equal(request.headers.authorization, "Bearer example-turn")
    if (status === 400 || status === 403) return reply.code(status).send(denial && { reason: denial })
    if (status === 0) {
      reply.hijack()
      request.raw.socket.destroy()
      return
    }
    const length = Number(request.headers["x-moyai-upload-length"])
    const body = await buffer(request.body as Readable)
    const meta = JSON.parse(body.subarray(0, length).toString())
    assert.equal(request.headers["content-length"], String(length + bytes.length))
    assert.deepEqual(body.subarray(length), bytes)
    calls.push(meta)
    if (uploadError) reply.header("x-moyai-slack-upload-error", uploadError)
    if (status !== 200) return reply.code(status).send("private details")
    return { channel: "C1", fileId: "F2" }
  })
  t.after(async () => {
    files.end()
    await Promise.all([api.close(), runner.close()])
    await rm(workspace, { recursive: true, force: true })
  })
  const url = await api.listen({ port: 0, host: "localhost" })
  await runner.listen({ port: 0, host: "localhost" })
  const turn = new AbortController()
  assert.equal(files.begin(undefined, turn.signal), undefined)
  const local = files.begin({ url, token: "example-turn" }, turn.signal)!
  assert.notEqual(local.token, "example-turn")
  const headers = { authorization: "Bearer " + local.token }
  const client = new Client({ name: "example", version: "1" })
  t.after(() => client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL(local.url), { requestInit: { headers } }))
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name),
    ["download_file", "download_profile_picture", "send_file"])
  const call = (name: string, args: object) => client.callTool({ name, arguments: { ...args } })
  const download = await call("download_file", { fileId: "F1" })
  assert.equal(download.isError, false)
  const path = (download.content as { text: string }[])[0].text.slice("Saved ".length)
  assert.deepEqual(await readFile(path), bytes)
  assert.ok(path.endsWith(".png"))
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { fileId: "F1" })
  const picture = await call("download_profile_picture", { user: "U2" })
  assert.equal(picture.isError, false)
  const avatarPath = (picture.content as { text: string }[])[0].text.slice("Saved ".length)
  assert.deepEqual(await readFile(avatarPath), bytes)
  assert.ok(avatarPath.endsWith(".jpg"))
  assert.deepEqual(calls.at(-1), { user: "U2" })
  status = 404
  const missing = await call("download_profile_picture", { user: "U404A" })
  assert.equal(missing.isError, true)
  assert.match(JSON.stringify(missing), /No Slack user/)
  assert.doesNotMatch(JSON.stringify(missing), /private details/)
  for (const [code, reason] of [
    [400, "invalid_arguments"], [403, "access_denied"], [404, "user_not_found"], [424, "missing_scope"],
    [429, "rate_limited"], [502, "transfer_failed"], [204, "interrupted"],
  ] as const) {
    status = code
    const picture = await call("download_profile_picture", { user: "U2" })
    assert.equal(picture.isError, true)
    const message = (picture.content as { text: string }[])[0].text
    assert.equal(message.split("\n")[0], "Moyai tool error: slack.avatar_" + reason)
    assert.doesNotMatch(message, /private details/)
  }
  status = 200
  const send = () => call("send_file", { path, text: "Report", channel: "C1", threadTs: "1700.123" })
  const result = await send()
  assert.equal(result.isError, false)
  assert.match(JSON.stringify(result), /F2/)
  assert.equal(typeof (calls.at(-1) as { requestId: number }).requestId, "number")
  assert.deepEqual(calls.at(-1), { filename: path.split("/").at(-1), text: "Report", channel: "C1", threadTs: "1700.123",
    requestId: (calls.at(-1) as { requestId: number }).requestId })
  // Slack delivery also shows the file in the web chat, under the same request so a retry shows it once.
  assert.match(JSON.stringify(result), /shownInMoyai/)
  assert.deepEqual(shared.at(-1), [path, "file:" + (calls.at(-1) as { requestId: number }).requestId, "Report"])
  assert.ok(JSON.stringify([result, download]).length < 1024)
  assert.doesNotMatch(JSON.stringify([result, download]), /example-turn|https?:/)
  const missingUpload = await call("send_file", { path: "missing-report.png" })
  assert.equal(missingUpload.isError, true)
  assert.match((missingUpload.content as { text: string }[])[0].text,
    /^Moyai tool error: slack.file_unreadable\nFile not found at .*missing-report\.png\. Relative paths resolve against the workspace root/)
  const outsideUpload = await call("send_file", { path: "/tmp/not-a-saved-capture.png" })
  assert.equal(outsideUpload.isError, true)
  assert.match((outsideUpload.content as { text: string }[])[0].text,
    /^Moyai tool error: slack.file_unreadable\n.*outside the workspace \(.*\) and not a saved desktop capture in this sandbox/)
  const secretUpload = await call("send_file", { path: "secret.txt" })
  assert.equal(secretUpload.isError, true)
  assert.match((secretUpload.content as { text: string }[])[0].text,
    /^Moyai tool error: slack.file_unreadable\n.*Hidden files, node_modules, and secret\/credential filenames/)
  status = 424
  const denied = await send()
  assert.equal(denied.isError, true)
  assert.match(JSON.stringify(denied), /files:write/)
  assert.match((denied.content as { text: string }[])[0].text, /^Moyai tool error: slack.file_missing_scope\n/)
  assert.doesNotMatch(JSON.stringify(denied), /private details/)
  status = 504
  uploadError = "transfer_timeout"
  const timedOut = await send()
  assert.equal(timedOut.isError, true)
  assert.match(JSON.stringify(timedOut), /Slack’s file upload server timed out\. No file was shared\./)
  assert.doesNotMatch(JSON.stringify(timedOut), /private details/)
  status = 502
  uploadError = "permission_check_failed"
  const recheck = await send()
  assert.equal(recheck.isError, true)
  assert.match(JSON.stringify(recheck), /Could not recheck Slack channel permissions\. No file was shared\./)
  uploadError = undefined
  // The server uploaded but could not see the share in time. The file may be in Slack, so the result
  // stays an error and tells the model to look before sending a second copy.
  status = 409
  const unverified = await send()
  assert.equal(unverified.isError, true)
  const unverifiedText = (unverified.content as { text: string }[])[0].text
  assert.match(unverifiedText, /^Moyai tool error: slack\.file_delivery_unconfirmed\nThe upload ran, but Moyai could not confirm/)
  assert.match(unverifiedText, /Do not call send_file again for this file yet: a new call posts a duplicate\. First read the place this call posted to: the channel itself if you set topLevel or named a channel other than this conversation's without threadTs, otherwise the thread \(the threadTs you passed, or this conversation's thread\)\. Resend only if the file is missing there\./)
  // A dropped connection says nothing about the upload either way, and gives the same resend rule.
  status = 0
  const dropped = await send()
  assert.equal(dropped.isError, true)
  assert.match((dropped.content as { text: string }[])[0].text,
    /^Moyai tool error: slack\.file_delivery_unconfirmed\nThe connection to Moyai dropped.*may or may not have been posted.*or this conversation's thread\)\. Resend only if the file is missing there\.$/)
  status = 502
  const before = calls.length
  const invalid = await call("send_file", { path, text: "   " })
  assert.equal(invalid.isError, true)
  assert.match((invalid.content as { text: string }[])[0].text, /^Moyai tool error: slack\.file_invalid_metadata\ntext must be non-empty/)
  assert.doesNotMatch(JSON.stringify(invalid), /unconfirmed/)
  const badChannel = await call("send_file", { path, channel: "#general" })
  assert.equal(badChannel.isError, true)
  assert.match((badChannel.content as { text: string }[])[0].text, /^Moyai tool error: slack\.file_invalid_metadata\nchannel must be a Slack channel ID/)
  const badThread = await call("send_file", { path, channel: "C1", threadTs: "not-a-ts" })
  assert.equal(badThread.isError, true)
  assert.match((badThread.content as { text: string }[])[0].text, /^Moyai tool error: slack\.file_invalid_metadata\nthreadTs must be a Slack message timestamp/)
  const preflight = await call("send_file", { path: ".hidden" })
  assert.equal(preflight.isError, true)
  assert.match((preflight.content as { text: string }[])[0].text, /^Moyai tool error: slack\.file_invalid_metadata\n.*filename.*No file was sent/)
  assert.equal(calls.length, before)
  // Reject before consuming the file, then reuse the same runner and descriptor source.
  status = 403
  assert.equal((await send()).isError, true)
  // Denials only a person can clear come back as a plain outcome, not a tool
  // error, so the agent reports the next step instead of retrying the call.
  for (const [reason, guidance] of [
    ["invalid_grant", "start a new Slack turn"],
    ["turn_inactive", "no longer has an active Slack upload grant"],
    ["channel_access_denied", "have access to the Slack channel"],
    ["bot_not_in_channel", "add it to the channel"],
    ["bot_update_required", "select Update app"],
    ["thread_paused", "Wait for the user to resume replies"],
  ]) {
    denial = reason
    const refused = await send()
    assert.equal(refused.isError, false)
    assert.ok(JSON.stringify(refused).includes(`[${reason}]`))
    assert.ok(JSON.stringify(refused).includes("No file was shared."))
    assert.ok(JSON.stringify(refused).includes(guidance))
  }
  for (const [reason, guidance] of [
    ["destination_mismatch", "omit channel and threadTs"],
    ["upload_url_rejected", "No file was shared"],
    // The server's catch-all 403 can cover states the agent can correct.
    ["access_denied", "check their Slack link and permissions"],
  ]) {
    denial = reason
    const failed = await send()
    assert.equal(failed.isError, true)
    assert.ok(JSON.stringify(failed).includes(`[${reason}]`))
    assert.ok(JSON.stringify(failed).includes(guidance))
  }
  denial = "destination_mismatch"
  const dmMismatch = await call("send_file", { path, channel: "D1" })
  assert.equal(dmMismatch.isError, true)
  assert.match(JSON.stringify(dmMismatch), /If this turn started in Slack, omit channel and threadTs/)
  assert.match(JSON.stringify(dmMismatch), /Otherwise, choose a shared Slack channel instead of a DM/)
  denial = "private diagnostic"
  const unknown = await send()
  assert.equal(unknown.isError, true)
  assert.match(JSON.stringify(unknown), /Check Slack access/)
  assert.doesNotMatch(JSON.stringify(unknown), /private diagnostic/)
  status = 400
  for (const [reason, errorClass, guidance] of [
    ["invalid_framing", "slack.file_invalid_framing", "saved and readable"],
    ["invalid_metadata", "slack.file_invalid_metadata", "Check the filename, destination, and file comment"],
    ["invalid_destination", "slack.file_invalid_destination", "Pick an accessible Slack channel with list_channels"],
    ["request_id_conflict", "slack.file_request_id_conflict", "already used for a different upload"],
    ["slack_rejected", "slack.file_slack_rejected", "Slack rejected the upload"],
  ]) {
    denial = reason
    const failed = await send()
    assert.equal(failed.isError, true)
    assert.equal((failed.content as { text: string }[])[0].text.split("\n")[0], "Moyai tool error: " + errorClass)
    assert.ok(JSON.stringify(failed).includes(`[${reason}]`))
    assert.ok(JSON.stringify(failed).includes(guidance))
  }
  denial = "private diagnostic"
  assert.doesNotMatch(JSON.stringify(await send()), /private diagnostic/)
  // A 400 without a recognizable reason (for example Fastify's own
  // content-length mismatch error) must not read as a Slack transfer failure.
  denial = undefined
  const bare = await send()
  assert.equal(bare.isError, true)
  assert.match((bare.content as { text: string }[])[0].text, /^Moyai tool error: slack\.file_invalid_framing\n/)
  assert.match(JSON.stringify(bare), /No file was shared/)
  status = 200
  // A capture that grew past its recorded size still sends exactly the bytes
  // that were measured, keeping the stream in step with content-length.
  const captureDir = await mkdtemp(join(tmpdir(), "moyai-slack-captures-"))
  t.after(() => rm(captureDir, { recursive: true, force: true }))
  const grown = join(captureDir, "grown-capture.bin")
  await writeFile(grown, Buffer.concat([bytes, Buffer.alloc(64, 7)]))
  captures.set(grown, { path: grown, size: bytes.length })
  const capped = await call("send_file", { path: grown, text: "Capture" })
  assert.equal(capped.isError, false)
  assert.match(JSON.stringify(capped), /F2/)
  // A file that shrank below its recorded size fails clearly instead of
  // stalling on a short request body.
  const shrunk = join(captureDir, "shrunk-capture.bin")
  await writeFile(shrunk, bytes.subarray(0, 1024))
  captures.set(shrunk, { path: shrunk, size: bytes.length })
  const short = await call("send_file", { path: shrunk, text: "Capture" })
  assert.equal(short.isError, true)
  assert.match((short.content as { text: string }[])[0].text, /^Moyai tool error: slack\.file_unreadable\n/)
  assert.match(JSON.stringify(short), /shrank while it was being sent/)
  const comment = "工具".repeat(4_000)
  assert.equal((await call("send_file", { path, text: comment })).isError, false)
  assert.equal((calls.at(-1) as { text: string }).text, comment)
  turn.abort()
  const probe = () => runner.inject({ method: "POST", url: "/slack-files/mcp", payload: {}, headers })
  assert.equal((await probe()).statusCode, 403)
  files.end()
  files.begin({ url, token: "next" }, new AbortController().signal)
  assert.equal((await probe()).statusCode, 403)
})

test("send_file in a private Moyai web chat shows media inline without hitting Slack when channel is omitted", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-web-slack-files-"))
  const api = Fastify()
  const runner = Fastify()
  let uploadCalls = 0
  api.addContentTypeParser("application/vnd.moyai.slack-file", (_, stream, done) => done(null, stream))
  api.post("/upload", async (_request, reply) => {
    uploadCalls++
    return reply.code(200).send({ channel: "C1", fileId: "F9" })
  })
  const url = await api.listen({ port: 0, host: "localhost" })
  const shared: string[] = []
  const shareMedia = async (path: string) => {
    shared.push(path)
    if (path.endsWith("missing.png")) return { ok: false as const, message: "File not found at that path. Verify the file exists and is saved before calling send_file.", reason: "unreadable" as const }
    if (path.endsWith("flaky.png")) return { ok: false as const, message: "Delivery to the Moyai chat is unconfirmed. Check the chat before retrying.", reason: "delivery_unconfirmed" as const }
    if (path.endsWith(".png")) return { ok: true as const, kind: "image" as const }
    return { ok: false as const, message: "Only images and videos show inline: PNG, JPEG, GIF or WebP up to 10 MiB, or MP4 or WebM up to 50 MiB. Use attach_file for other files.", reason: "unsupported_type" as const }
  }
  const files = registerSlackFiles(runner, root, undefined, shareMedia)
  await runner.listen({ port: 0, host: "localhost" })
  t.after(async () => {
    await files.end()
    await Promise.all([api.close(), runner.close()])
    await rm(root, { recursive: true, force: true })
  })
  await writeFile(join(root, "shot.png"), Buffer.from("89504e470d0a1a0a", "hex"))
  await writeFile(join(root, "notes.md"), "# notes")
  const turn = new AbortController()
  const local = files.begin({ url, token: "example-turn" }, turn.signal)!
  files.setTurn({ origin: false })
  const client = new Client({ name: "example", version: "1" })
  await client.connect(new StreamableHTTPClientTransport(new URL(local.url),
    { requestInit: { headers: { authorization: "Bearer " + local.token } } }))
  t.after(() => client.close())
  const call = (args: object) => client.callTool({ name: "send_file", arguments: { ...args } })

  // Omitting channel in a private web chat shares inline in Moyai without calling Slack upload.
  const shown = await call({ path: "shot.png", text: "UI proof" })
  assert.equal(shown.isError, false, JSON.stringify(shown))
  assert.match(JSON.stringify(shown), /Shown inline in the Moyai web chat only, as an image/)
  assert.equal(uploadCalls, 0)
  assert.deepEqual(shared, ["shot.png"])

  // Non-media file without channel tells the caller to use attach_file or pass a Slack channel.
  const nonMedia = await call({ path: "notes.md" })
  assert.equal(nonMedia.isError, true)
  assert.match((nonMedia.content as { text: string }[])[0].text, /^Moyai tool error: slack\.file_invalid_destination\n/)
  assert.match(JSON.stringify(nonMedia), /attach_file/)
  assert.match(JSON.stringify(nonMedia), /list_channels/)
  assert.equal(uploadCalls, 0)

  // Missing file still reports slack.file_unreadable.
  const missing = await call({ path: "missing.png" })
  assert.equal(missing.isError, true)
  assert.match((missing.content as { text: string }[])[0].text, /^Moyai tool error: slack\.file_unreadable\nFile not found/)
  assert.equal(uploadCalls, 0)

  // Unconfirmed Moyai chat delivery does not mislabel as a destination error or suggest Slack.
  const flaky = await call({ path: "flaky.png" })
  assert.equal(flaky.isError, true)
  assert.match((flaky.content as { text: string }[])[0].text, /^Moyai tool error: slack\.file_delivery_unconfirmed\n/)
  assert.doesNotMatch(JSON.stringify(flaky), /list_channels/)
  assert.equal(uploadCalls, 0)

  // Passing an explicit Slack channel uploads to Slack AND shares inline.
  const explicit = await call({ path: "shot.png", channel: "C1", text: "For the channel" })
  assert.equal(explicit.isError, false, JSON.stringify(explicit))
  assert.equal(uploadCalls, 1)
  assert.match(JSON.stringify(explicit), /F9/)
})

test("a live direction stages its inputs once and keeps text when one file fails", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-inputs-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const read = t.mock.fn(async (_messageId: string, id: string) => id === "F1"
    ? new Response("plot", { headers: { "content-length": "4", "x-moyai-extension": ".png" } })
    : new Response(null, { status: 424 }))
  const prepare = prepareInputs(root, new AbortController().signal, read)
  const steering = new TurnSteering({ runId: "run", sessionId: "session", writerEpoch: 1 }, prepare)
  const received: string[] = []
  steering.connect(async text => { received.push(text); return { outcome: "injected" } })
  const files = { messageId: "msg", files: [{ id: "F1", name: "../plot.png" }, { id: "F2" }] }
  const submit = () => steering.submit("update", "review", files)
  assert.deepEqual(await Promise.all([submit(), submit()]), ["injected", "injected"])
  assert.equal(await steering.submit("update", "review", { ...files, files: [] }), "uncertain")
  assert.equal(read.mock.callCount(), 2)
  const paths = await readdir(root)
  assert.equal(paths.length, 1)
  assert.match(paths[0], /^attachment-[-a-f0-9]+\.png$/)
  const path = join(root, paths[0])
  assert.equal(await readFile(path, "utf8"), "plot")
  assert.equal(received.length, 1)
  assert.ok(received[0].startsWith("review") && received[0].includes(path))
  assert.match(received[0], /Missing app permissions/)
})

test("a stalled attachment cannot block a prompt, while cancelling the turn still wins", async t => {
  const controller = new AbortController()
  const stalled = new AbortController()
  const timeout = t.mock.method(AbortSignal, "timeout", () => stalled.signal)
  const prepare = prepareInputs(tmpdir(), controller.signal, (_messageId, _id, signal) => {
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  })
  const inputs = { messageId: "message", files: [{ id: "F1" }] }
  const prompt = prepare("still here", inputs)
  assert.equal(timeout.mock.callCount(), 1)
  stalled.abort()
  assert.match((await prompt).prompt, /still here[\s\S]*File unavailable/)
  controller.abort()
  await assert.rejects(prepare("cancelled", inputs), { name: "AbortError" })
})

test("closing a turn cancels all input writes before checkpoint and preserves the direction", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-closing-"))
  const run = new AbortController()
  t.after(async () => {
    run.abort()
    await rm(root, { recursive: true, force: true })
  })
  const signals: AbortSignal[] = []
  const prepare = prepareInputs(root, run.signal, async (_messageId, _id, signal) => {
    signals.push(signal)
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([1])) },
    })
    return new Response(body, { headers: { "content-length": "2" } })
  })
  const steering = new TurnSteering({ runId: "run", sessionId: "session", writerEpoch: 1 }, prepare)
  steering.connect(async () => assert.fail("a partial upload reached the harness"))
  const files = { messageId: "msg", files: [{ id: "F1" }, { id: "F2" }] }
  const submit = () => steering.submit("update", "review", files)
  const pending = submit()
  for (let n = 0; n < 100 && (await readdir(root)).length < 2; n++) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal((await readdir(root)).length, 2)
  await steering.disconnect()
  assert.equal(run.signal.aborted, false)
  assert.ok(signals.every(signal => signal.aborted))
  assert.deepEqual(await readdir(root), [])
  assert.equal(await pending, "promptRequired")
  assert.equal(await submit(), "promptRequired")
})

test("an interrupted transfer is safe to retry until injection begins", async () => {
  const run = new AbortController()
  const prepare = prepareInputs(tmpdir(), run.signal, async () => {
    run.abort()
    throw run.signal.reason
  })
  const steering = new TurnSteering({ runId: "run", sessionId: "session", writerEpoch: 1 }, prepare)
  steering.connect(async () => assert.fail("an interrupted transfer reached the harness"))
  const submit = () => steering.submit("update", "review", { messageId: "msg", files: [{ id: "F" }] })
  assert.equal(await submit(), "promptRequired")
  assert.equal(await submit(), "promptRequired")
  await steering.disconnect()
})

test("image blocks preserve input order and keep binary data out of the text prompt", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-images-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const prepare = prepareInputs(root, new AbortController().signal, async (_messageId, id) => {
    if (id === "first") await new Promise(resolve => setImmediate(resolve))
    const type = id === "document" ? "application/octet-stream" : "image/png"
    return new Response(id, { headers: { "content-length": String(id.length), "content-type": type } })
  })
  const { prompt, inputImages } = await prepare("compare", {
    messageId: "msg", files: [{ id: "first" }, { id: "document", name: "looks-like.png" }, { id: "last" }],
  })
  assert.deepEqual(inputImages.map(image => Buffer.from(image.data, "base64").toString()), ["first", "last"])
  for (const { data } of inputImages) assert.ok(!prompt.includes(data))
  assert.equal((await readdir(root)).length, 3)
})

test("only successfully staged images count against one prompt's inline allowance", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-preview-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const image = Buffer.alloc(4 * 1024 * 1024, 7)
  const prepare = prepareInputs(root, new AbortController().signal, async (_messageId, id) =>
    new Response(id === "partial" ? image.subarray(0, 1) : image, {
      headers: { "content-length": String(image.length), "content-type": "image/png" },
    }))
  const result = await prepare("compare", { messageId: "msg", files: [{ id: "partial" }, { id: "complete" }] })
  const followUp = await prepare("and this", { messageId: "next", files: [{ id: "another" }] })
  assert.match(result.prompt, /File unavailable/)
  assert.deepEqual([result.inputImages.length, followUp.inputImages.length], [1, 1])
  assert.equal((await readdir(root)).length, 2)
})

test("oversize inline images get a smaller preview while the staged original stays intact", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-large-preview-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const image = spawnSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "testsrc=size=1850x1300", "-frames:v", "1",
    "-c:v", "png", "-compression_level", "0", "-f", "image2pipe", "pipe:1",
  ], { maxBuffer: 8 * 1024 * 1024 })
  if ((image.error as NodeJS.ErrnoException)?.code === "ENOENT") return t.skip("Requires the runner image's ffmpeg")
  assert.equal(image.status, 0, image.stderr.toString())
  const original = image.stdout
  assert.ok(original.length > 6 * 1024 * 1024)
  const prepare = prepareInputs(root, new AbortController().signal, async () => new Response(original, {
    headers: { "content-type": "image/png", "content-length": String(original.length), "x-moyai-extension": ".png" },
  }))
  const { inputImages } = await prepare("read", { messageId: "msg", files: [{ id: "screenshot" }] })
  assert.equal(inputImages[0]?.mimeType, "image/jpeg")
  assert.ok(inputImages[0].data.length < 8 * 1024 * 1024)
  const [path] = await readdir(root)
  assert.deepEqual(await readFile(join(root, path)), original)
})

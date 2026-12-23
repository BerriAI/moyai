import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { createRunnerApp } from "@moyai/runner"
import { signSessionToken } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { PostgresStore } from "../db/store.js"
import { createServer } from "../index.js"
import { internalMcpAccess } from "../runtime/delegation-access.js"
import { wakePrefix } from "../runtime/tasks.js"

for (const backend of ["memory", "postgres"]) it(`${backend} exports an owner-requested local commit and downloads it without a runner after pause`, async t => {
  const database = process.env.MOYAI_TEST_DATABASE_URL
  if (backend === "postgres" && !database) return t.skip("MOYAI_TEST_DATABASE_URL not set")
  const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-handoff-"))
  t.after(() => rm(workspaceDir, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workspaceDir, stdio: "pipe" }).toString().trim()
  const commit = (message: string) =>
    git("-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "-m", message)
  git("init", "-b", "main")
  // Only GitHub-form remotes are recognized; point pushes at a local bare repo to detect any writes.
  const remote = join(workspaceDir, "remote.git")
  git("init", "--bare", remote)
  git("remote", "add", "origin", "https://github.com/example/project.git")
  git("remote", "set-url", "--push", "origin", remote)
  await writeFile(join(workspaceDir, "notes.txt"), "base\n")
  git("add", "notes.txt")
  commit("Base")
  const base = git("rev-parse", "HEAD")
  git("-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "tag", "-a", "base-tag", "-m", "Base tag")
  const tagObject = git("rev-parse", "base-tag")
  const branch = "feature/local-only"
  git("switch", "-c", branch)
  await writeFile(join(workspaceDir, "notes.txt"), "changed\n")
  const binary = Buffer.from([0, 255, 82, 0, 10])
  await writeFile(join(workspaceDir, "binary.bin"), binary)
  git("add", "notes.txt", "binary.bin")
  commit("Local change")
  const head = git("rev-parse", "HEAD")

  const runner = createRunnerApp({ workspaceDir, computer: false })
  t.after(() => runner.close())
  const endpoint = await runner.listen({ port: 0, host: "127.0.0.1" })
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "local", MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_SANDBOX_ENDPOINTS: endpoint, MOYAI_PUBLIC_URL: "https://moyai.example.com" })
  const server = await createServer({ config, store: backend === "postgres" ? new PostgresStore(database!) : undefined })
  const ownerId = randomUUID()
  const auth = (id: string) => ({ authorization: "Bearer " + signSessionToken({
    id, name: id, email: `${id}@example.test`, role: "member", teamId: null,
  }, config.sessionSecret) })
  const session = await server.orchestrator.createSession({ userId: ownerId, harnessId: "codex" })
  t.after(async () => {
    await server.store.deleteSession(session.id)
    await server.close()
  })
  await server.store.updateSession(session.id, { status: "running", sandboxId: "sandbox", sandboxEndpoint: endpoint, writerEpoch: 1 })
  // The checkpoint request establishes the writer binding even though the upload fails.
  assert.notEqual((await runner.inject({ method: "POST", url: "/checkpoint", payload: {
    sessionId: session.id, writerEpoch: 1, uploadUrl: "http://127.0.0.1:1/checkpoint",
  } })).statusCode, 200)
  const run = await server.store.createRun({
    id: `run-${randomUUID()}`, sessionId: session.id, operationKey: "handoff", status: "running",
    prompt: "Commit locally and export a patch, without pushing.", harnessId: session.harnessId, modelId: session.modelId,
    initiatorUserId: ownerId, initiatorSource: "web",
    sandboxId: "sandbox", writerEpoch: 1, traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
  await server.store.appendEvent(session.id, run.id, "user_message", { text: run.prompt, userId: session.userId })
  const input = { path: ".", repository: "example/project", branch, base, commit: head }
  const request = (changes: Partial<typeof input> = {}, runId = run.id, userId = ownerId) => {
    const { token, url } = internalMcpAccess(config, "delegation", {
      runId, sessionId: session.id, userId, sandboxId: "sandbox", writerEpoch: 1, localHandoffOnly: true,
    })
    return server.app.inject({
      method: "POST", url: new URL(url).pathname,
      headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
      payload: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "export_local_handoff", arguments: { ...input, ...changes } } },
    })
  }
  const call = async (...args: Parameters<typeof request>) => {
    const response = await request(...args)
    assert.equal(response.statusCode, 200, response.body)
    return response.json().result
  }
  const sessionPath = `/api/sessions/${session.id}`
  const detail = async () => (await server.app.inject({ url: sessionPath + "?metadataOnly=true", headers: auth(ownerId) })).json()

  const empty = await call({ base: head })
  assert.equal(empty?.isError, true, JSON.stringify(empty))
  assert.match(empty.content[0].text, /no committed changes/i)
  assert.deepEqual((await detail()).localHandoffs, [])
  const invalid = await call({ commit: base })
  assert.equal(invalid.isError, true, JSON.stringify(invalid))
  assert.match(invalid.content[0].text, /checkout changed/i)
  const wrongBase = await call({ base: tagObject })
  assert.equal(wrongBase.isError, true, JSON.stringify(wrongBase))
  assert.match(wrongBase.content[0].text, /full SHA of an available ancestor commit/i)
  assert.deepEqual((await detail()).localHandoffs, [])

  const exported = await call()
  assert.notEqual(exported.isError, true, JSON.stringify(exported))
  assert.deepEqual(await call(), exported)
  const path = `${sessionPath}/git/handoffs/${run.id}`
  const href = new URL(path, config.publicUrl).href
  for (const expected of [href, branch, base, head]) assert.ok(exported.content[0].text.includes(expected))
  assert.equal(git("--git-dir", remote, "for-each-ref"), "")
  assert.equal(git("rev-parse", "HEAD"), head)
  assert.equal(git("status", "--porcelain", "--untracked-files=no"), "")

  const foreignId = randomUUID()
  const savedWakeIds: string[] = []
  for (const [initiatorUserId, initiatorSource, interactive, allowed] of [
    [ownerId, "web", true, true],
    [ownerId, "web", false, false],
    [foreignId, "web", true, false],
    [ownerId, "automation", false, false],
  ] as const) {
    const wake = await server.store.createRun({
      ...run, id: `run-${randomUUID()}`, operationKey: wakePrefix + randomUUID(),
      initiatorUserId, initiatorSource,
    })
    await server.store.appendEvent(session.id, wake.id, "user_message", {
      text: run.prompt, automatic: true, background: true, interactive,
    })
    // A run marked as an automation's with no stored automation has no creator, so its grant is refused outright.
    if (initiatorSource === "automation") {
      assert.equal((await request({}, wake.id, initiatorUserId)).statusCode, 403)
      await server.store.updateRun(wake.id, { status: "completed", finishedAt: new Date().toISOString() })
      continue
    }
    const result = await call({}, wake.id, initiatorUserId)
    if (allowed) {
      assert.notEqual(result.isError, true, JSON.stringify(result))
      assert.match(result.content[0].text, /Download patch/)
      savedWakeIds.push(wake.id)
    } else {
      assert.equal(result.isError, true, JSON.stringify(result))
      assert.match(result.content[0].text, /session owner/)
    }
    await server.store.updateRun(wake.id, { status: "completed", finishedAt: new Date().toISOString() })
  }

  await server.store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
  await server.store.updateSession(session.id, { status: "paused", sandboxId: null, sandboxEndpoint: null, writerEpoch: 2 })
  await runner.close()
  const paused = await detail()
  assert.equal(paused.session.status, "paused")
  assert.equal(paused.session.sandboxId, null)
  assert.deepEqual(paused.localHandoffs, [run.id, ...savedWakeIds].sort().map(runId =>
    ({ runId, repository: input.repository, branch, base, commit: head, url: new URL(`${sessionPath}/git/handoffs/${runId}`, config.publicUrl).href })))
  const download = await server.app.inject({ url: path, headers: auth(ownerId) })
  assert.equal(download.statusCode, 200, download.body)
  assert.match(String(download.headers["content-disposition"]), /^attachment; .*\.patch"$/)
  assert.equal(download.headers["cache-control"], "private, no-store")
  git("switch", "--detach", base)
  const patchFile = join(workspaceDir, "handoff.patch")
  await writeFile(patchFile, download.rawPayload)
  git("apply", "--index", patchFile)
  assert.equal(await readFile(join(workspaceDir, "notes.txt"), "utf8"), "changed\n")
  assert.deepEqual(await readFile(join(workspaceDir, "binary.bin")), binary)

  const foreign = auth(randomUUID())
  assert.equal((await server.app.inject({ url: path, headers: foreign })).statusCode, 404)
  assert.equal((await server.app.inject({ url: sessionPath, headers: foreign })).statusCode, 404)
  assert.equal((await server.app.inject(path)).statusCode, 401)
})

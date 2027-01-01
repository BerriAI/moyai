// Characterization tests for workspace checkpointing and resume, written before the core/durable refactor (#2114).
// They drive a real server, real runners and local checkpoint files through public entry points only, so they
// keep passing when code moves between files or packages and fail when the behaviour changes.
import { describe, it, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { createServer as createHttpServer } from "node:http"
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import type { FastifyReply } from "fastify"
import { createRunnerApp } from "@moyai/runner"
import type { RunnerTurnRequest } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import {
  CHECKPOINT_LEASE_RENEWAL_WINDOW_MS, CHECKPOINT_RECOVERY_MARGIN_MS, CHECKPOINT_RUNNER_BUDGET_MS, checkpointAbandonedAfterMs,
} from "./checkpoint-policy.js"
import { runnerBindKeys } from "./runner-bind.fixture.js"
import { allowedCheckpointOrigins, createCheckpointStorage, createUploadBucket } from "./storage.js"

const SANDBOX_EVENTS = ["sandbox_allocated", "sandbox_resumed", "sandbox_checkpointed", "sandbox_checkpoint_failed", "sandbox_released"]

/** Two real runners, a fake model gateway, the in-memory store and checkpoints in local files. */
async function checkpointFixture(t: TestContext, hooks: {
  /** Runs before the runner handles a checkpoint request. Throwing, or sending a reply, fails the checkpoint. */
  onCheckpoint?: (reply: FastifyReply) => Promise<void>
  /** Rewrites the runner's answer to the activity probe. */
  activity?: (activity: Record<string, unknown>) => Record<string, unknown>
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "moyai-checkpoint-lifecycle-"))
  const { privateKey, publicKey } = runnerBindKeys()
  const runners = ["first", "second"].map(name => {
    const workspace = join(directory, name)
    return { workspace, app: createRunnerApp({ workspaceDir: workspace, computer: false, bindPublicKey: publicKey }), endpoint: "" }
  })
  const turns: RunnerTurnRequest[] = []
  const gateway = createHttpServer(async (req, res) => {
    for await (const _ of req) { /* The prompt is not inspected. */ }
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "Turn complete" } }] })}\n\ndata: [DONE]\n\n`)
  })
  t.after(async () => {
    await Promise.all(runners.map(runner => runner.app.close()))
    await new Promise<void>(resolve => gateway.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  })
  for (const runner of runners) {
    runner.app.addHook("preHandler", async (request, reply) => {
      if (request.method === "POST" && request.url === "/checkpoint") await hooks.onCheckpoint?.(reply)
      if (request.method !== "POST" || request.url !== "/turns") return
      const turn = request.body as RunnerTurnRequest
      turns.push(structuredClone(turn))
      // No such binary, so the runner answers through the fake gateway.
      turn.harness.command = "fixture-gateway-direct"
    })
    runner.app.addHook("onSend", async (request, _reply, payload) => {
      if (!hooks.activity || request.method !== "GET" || request.url !== "/activity" || typeof payload !== "string") return payload
      return JSON.stringify(hooks.activity(JSON.parse(payload)))
    })
    runner.endpoint = await runner.app.listen({ port: 0, host: "127.0.0.1" })
  }
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve))
  const address = gateway.address()
  assert.ok(address && typeof address !== "string")
  const config = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_AUTH_MODE: "dev",
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_SANDBOX_ENDPOINTS: runners.map(runner => runner.endpoint).join(","),
    MOYAI_RUNNER_BIND_PRIVATE_KEY: privateKey,
    LITELLM_API_BASE: `http://127.0.0.1:${address.port}/v1`,
    MOYAI_LOCAL_CHECKPOINT_DIR: join(directory, "checkpoints"),
  })
  const server = await createServer({ config })
  t.after(() => server.close())
  const storage = createCheckpointStorage(config)

  const session = async (id: string) => {
    const current = await server.store.getSession(id)
    assert.ok(current, `Expected session ${id}`)
    return current
  }

  async function waitForTurn(sessionId: string, runId: string) {
    for (let i = 0; i < 250; i++) {
      const [current, run] = await Promise.all([server.store.getSession(sessionId), server.store.getRun(runId)])
      if (run?.finishedAt && current?.status === (run.status === "failed" ? "failed" : "idle")) {
        assert.equal(run.status, "completed", run.error ?? undefined)
        return run
      }
      await delay(20)
    }
    assert.fail(`Timed out waiting for ${runId}`)
  }

  async function create(prompt: string) {
    const response = await server.app.inject({ method: "POST", url: "/api/sessions", payload: { harnessId: "claude-code", prompt } })
    assert.equal(response.statusCode, 201, response.body)
    const { session: created, run } = response.json()
    await waitForTurn(created.id, run.id)
    return created.id as string
  }

  async function send(sessionId: string, content: string) {
    const response = await server.app.inject({ method: "POST", url: `/api/sessions/${sessionId}/messages`, payload: { content } })
    assert.equal(response.statusCode, 202, response.body)
    return waitForTurn(sessionId, response.json().run.id)
  }

  /** The directory the session's bound sandbox works in. */
  async function workspaceFor(sessionId: string) {
    const { sandboxEndpoint } = await session(sessionId)
    const runner = runners.find(runner => runner.endpoint === sandboxEndpoint)
    assert.ok(runner, `Expected a bound workspace for ${sessionId}`)
    return runner.workspace
  }

  /** Sandbox lifecycle events after `afterSeq`, oldest first. */
  async function sandboxEvents(sessionId: string, afterSeq = 0) {
    return (await server.store.listEvents(sessionId))
      .filter(event => event.seq > afterSeq && SANDBOX_EVENTS.includes(event.kind))
      .map(({ kind, runId, payload }) => ({ kind, runId, payload }))
  }

  const lastSeq = async (sessionId: string) => (await server.store.listEvents(sessionId)).at(-1)?.seq ?? 0
  /** Fails unless the archive for `key` can be read back from checkpoint storage. */
  const archiveExists = async (key: string) => access(fileURLToPath(await storage.getDownloadUrl(key)))
  /** The sandbox is gone without a fresh checkpoint, as after a reclaimed lease. */
  const loseSandbox = (sessionId: string) => server.store.updateSession(sessionId, {
    sandboxId: null, sandboxEndpoint: null, sandboxBootId: null, status: "paused",
  })

  /**
   * A session that was checkpointed once and is running again on a sandbox restored from that checkpoint.
   * "first.txt" is in the checkpoint; "later.txt" was written after it and exists only in the live workspace.
   */
  async function resumedWithCheckpoint() {
    const sessionId = await create("Start work")
    await writeFile(join(await workspaceFor(sessionId), "first.txt"), "saved in the first checkpoint")
    const { checkpointKey } = await server.orchestrator.checkpointAndRelease(sessionId)
    await send(sessionId, "Continue work")
    await writeFile(join(await workspaceFor(sessionId), "later.txt"), "written after the first checkpoint")
    return { sessionId, checkpointKey, bound: await session(sessionId), afterSeq: await lastSeq(sessionId) }
  }

  return { server, storage, turns, session, create, send, workspaceFor, sandboxEvents, lastSeq, archiveExists, loseSandbox, resumedWithCheckpoint }
}

const failWhenAsked = (state: { fail: boolean }) => async () => {
  if (state.fail) throw new Error("Checkpoint upload rejected")
}

describe("checkpoint and release", () => {
  it("saves the workspace, pauses the session on the new key and emits sandbox_checkpointed then sandbox_released", async t => {
    const f = await checkpointFixture(t)
    const sessionId = await f.create("Start work")
    const before = await f.session(sessionId)
    assert.ok(before.sandboxId && before.sandboxEndpoint)
    assert.equal(before.latestCheckpointKey, null)
    // The first bind of a session that has no checkpoint is an allocation, not a resume.
    assert.deepEqual((await f.sandboxEvents(sessionId)).map(event => event.kind), ["sandbox_allocated"])
    const afterSeq = await f.lastSeq(sessionId)

    const { checkpointKey } = await f.server.orchestrator.checkpointAndRelease(sessionId)

    assert.match(checkpointKey, new RegExp(`^checkpoints/${sessionId}/epoch-${before.writerEpoch}-\\d+\\.tar\\.gz$`))
    assert.deepEqual(await f.sandboxEvents(sessionId, afterSeq), [
      { kind: "sandbox_checkpointed", runId: null, payload: { checkpointKey } },
      { kind: "sandbox_released", runId: null, payload: { sandboxId: before.sandboxId } },
    ])
    const paused = await f.session(sessionId)
    assert.equal(paused.status, "paused")
    assert.equal(paused.sandboxId, null)
    assert.equal(paused.sandboxEndpoint, null)
    assert.equal(paused.latestCheckpointKey, checkpointKey)
    assert.equal(paused.checkpointNativeSessionId ?? null, before.nativeSessionId ?? null)
    assert.equal(paused.checkpointStartedAt ?? null, null)
    assert.equal(paused.writerEpoch, before.writerEpoch)
    await f.archiveExists(checkpointKey)
  })

  it("refuses a session with no active sandbox without touching its checkpoint or emitting events", async t => {
    const f = await checkpointFixture(t)
    const sessionId = await f.create("Start work")
    const { checkpointKey } = await f.server.orchestrator.checkpointAndRelease(sessionId)
    const afterSeq = await f.lastSeq(sessionId)

    await assert.rejects(f.server.orchestrator.checkpointAndRelease(sessionId), /has no active sandbox to checkpoint/)

    const current = await f.session(sessionId)
    assert.equal(current.status, "paused")
    assert.equal(current.latestCheckpointKey, checkpointKey)
    assert.deepEqual(await f.sandboxEvents(sessionId, afterSeq), [])
    await f.archiveExists(checkpointKey)
  })

  it("refuses with a 409 while the runner reports active work, and keeps the sandbox and the previous checkpoint", async t => {
    let busy = false
    const f = await checkpointFixture(t, {
      activity: activity => busy ? { ...activity, canRelease: false, reason: "A background process is running" } : activity,
    })
    const { sessionId, checkpointKey, bound, afterSeq } = await f.resumedWithCheckpoint()
    busy = true

    await assert.rejects(f.server.orchestrator.checkpointAndRelease(sessionId), (error: Error & { statusCode?: number }) => {
      assert.equal(error.message, "A background process is running")
      assert.equal(error.statusCode, 409)
      return true
    })

    const current = await f.session(sessionId)
    assert.equal(current.status, "idle")
    assert.equal(current.sandboxId, bound.sandboxId)
    assert.equal(current.latestCheckpointKey, checkpointKey)
    assert.deepEqual(await f.sandboxEvents(sessionId, afterSeq), [])
  })
})

describe("a failed checkpoint never loses the previous good one", () => {
  it("keeps the previous key, its archive and the sandbox when a release fails, then restores that checkpoint", async t => {
    const state = { fail: false }
    const f = await checkpointFixture(t, { onCheckpoint: failWhenAsked(state) })
    const { sessionId, checkpointKey, bound, afterSeq } = await f.resumedWithCheckpoint()
    state.fail = true

    await assert.rejects(f.server.orchestrator.checkpointAndRelease(sessionId), /^Error: Checkpoint failed \(500\)/)

    const current = await f.session(sessionId)
    assert.equal(current.status, "idle")
    assert.equal(current.sandboxId, bound.sandboxId)
    assert.equal(current.sandboxEndpoint, bound.sandboxEndpoint)
    assert.equal(current.writerEpoch, bound.writerEpoch)
    assert.equal(current.latestCheckpointKey, checkpointKey)
    assert.equal(current.checkpointStartedAt ?? null, null)
    assert.deepEqual(await f.sandboxEvents(sessionId, afterSeq), [], "a direct checkpoint that fails emits no sandbox event")
    await f.archiveExists(checkpointKey)
    // The live workspace is untouched, so the next turn carries on where it was.
    assert.equal(await readFile(join(await f.workspaceFor(sessionId), "later.txt"), "utf8"), "written after the first checkpoint")

    // The sandbox is then lost. The previous checkpoint is still what the next turn restores.
    const lostWorkspace = await f.workspaceFor(sessionId)
    await rm(join(lostWorkspace, "first.txt"))
    await rm(join(lostWorkspace, "later.txt"))
    await f.loseSandbox(sessionId)
    const run = await f.send(sessionId, "Continue after the loss")
    assert.equal(f.turns.at(-1)?.restoreUrl, await f.storage.getDownloadUrl(checkpointKey))
    const restored = await f.workspaceFor(sessionId)
    assert.equal(await readFile(join(restored, "first.txt"), "utf8"), "saved in the first checkpoint")
    await assert.rejects(access(join(restored, "later.txt")), { code: "ENOENT" })
    assert.deepEqual((await f.sandboxEvents(sessionId, afterSeq)).map(({ kind, runId }) => ({ kind, runId })), [
      { kind: "sandbox_resumed", runId: run.id },
    ])
  })

  it("records one sandbox_checkpoint_failed when an idle release fails, and replaces the key only once a later one succeeds", async t => {
    const state = { fail: false }
    const f = await checkpointFixture(t, { onCheckpoint: failWhenAsked(state) })
    const { sessionId, checkpointKey, bound, afterSeq } = await f.resumedWithCheckpoint()
    t.mock.method(console, "warn", () => {})
    state.fail = true
    const lastActiveAt = new Date(0).toISOString()
    await f.server.store.updateSession(sessionId, { lastActiveAt })

    assert.equal(await f.server.orchestrator.reapIdleSessions(), 0)

    const failed = await f.session(sessionId)
    assert.equal(failed.status, "idle")
    assert.equal(failed.sandboxId, bound.sandboxId)
    assert.equal(failed.latestCheckpointKey, checkpointKey)
    assert.equal(failed.lastActiveAt, lastActiveAt, "a failed checkpoint is not activity")
    assert.equal(failed.idleCheckpointRetry?.failures, 1)
    assert.deepEqual(await f.sandboxEvents(sessionId, afterSeq), [{
      kind: "sandbox_checkpoint_failed", runId: null,
      payload: { sandboxId: bound.sandboxId, host: new URL(bound.sandboxEndpoint!).host, errorClass: "Error" },
    }])
    await f.archiveExists(checkpointKey)

    // The runner recovers and the retry delay has passed.
    state.fail = false
    await f.server.store.updateSession(sessionId, { idleCheckpointRetry: null })
    assert.equal(await f.server.orchestrator.reapIdleSessions(), 1)

    const released = await f.session(sessionId)
    assert.equal(released.status, "paused")
    assert.equal(released.sandboxId, null)
    assert.ok(released.latestCheckpointKey && released.latestCheckpointKey !== checkpointKey)
    assert.equal(released.idleCheckpointRetry ?? null, null)
    assert.deepEqual((await f.sandboxEvents(sessionId, afterSeq)).slice(1), [
      { kind: "sandbox_checkpointed", runId: null, payload: { checkpointKey: released.latestCheckpointKey } },
      { kind: "sandbox_released", runId: null, payload: { sandboxId: bound.sandboxId } },
    ])
    await f.archiveExists(released.latestCheckpointKey)
  })

  it("keeps the previous key when a live save fails, and a live save that succeeds replaces it without any event", async t => {
    const state = { fail: false }
    const f = await checkpointFixture(t, { onCheckpoint: failWhenAsked(state) })
    const { sessionId, checkpointKey, bound, afterSeq } = await f.resumedWithCheckpoint()
    // A live save needs the session to have been idle for a while, and used since its last checkpoint.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 })
    state.fail = true

    await assert.rejects(f.server.orchestrator.checkpointAndRelease(sessionId, undefined, "save"), /Checkpoint failed \(500\)/)

    const failed = await f.session(sessionId)
    assert.equal(failed.status, "idle")
    assert.equal(failed.sandboxId, bound.sandboxId)
    assert.equal(failed.latestCheckpointKey, checkpointKey)
    await f.archiveExists(checkpointKey)

    state.fail = false
    const saved = await f.server.orchestrator.checkpointAndRelease(sessionId, undefined, "save")

    assert.notEqual(saved.checkpointKey, checkpointKey)
    const current = await f.session(sessionId)
    assert.equal(current.status, "idle")
    assert.equal(current.sandboxId, bound.sandboxId)
    assert.equal(current.sandboxEndpoint, bound.sandboxEndpoint)
    assert.equal(current.latestCheckpointKey, saved.checkpointKey)
    assert.equal(current.lastActiveAt, bound.lastActiveAt, "a live save is not activity")
    assert.deepEqual(await f.sandboxEvents(sessionId, afterSeq), [], "a live save emits no sandbox event")
    await f.archiveExists(saved.checkpointKey)
    t.mock.timers.reset()
    // The sandbox kept running, so the workspace is still there.
    assert.equal(await readFile(join(await f.workspaceFor(sessionId), "later.txt"), "utf8"), "written after the first checkpoint")
  })
})

describe("resume from a checkpoint", () => {
  it("binds a new sandbox, restores the saved files and emits sandbox_resumed for the resuming run", async t => {
    const f = await checkpointFixture(t)
    const sessionId = await f.create("Start work")
    const first = await f.session(sessionId)
    const firstWorkspace = await f.workspaceFor(sessionId)
    await writeFile(join(firstWorkspace, "notes.md"), "Keep this across the release")
    const { checkpointKey } = await f.server.orchestrator.checkpointAndRelease(sessionId)
    // Whatever sandbox comes next starts without the file.
    await rm(join(firstWorkspace, "notes.md"), { force: true })
    const afterSeq = await f.lastSeq(sessionId)

    const run = await f.send(sessionId, "Continue work")

    const resumed = await f.session(sessionId)
    assert.equal(resumed.status, "idle")
    assert.ok(resumed.sandboxId && resumed.sandboxEndpoint)
    assert.notEqual(resumed.sandboxId, first.sandboxId)
    assert.equal(resumed.writerEpoch, first.writerEpoch + 1)
    assert.equal(resumed.latestCheckpointKey, checkpointKey, "resuming keeps the checkpoint it restored from")
    const events = await f.sandboxEvents(sessionId, afterSeq)
    assert.deepEqual(events.map(({ kind, runId }) => ({ kind, runId })), [{ kind: "sandbox_resumed", runId: run.id }])
    assert.equal(events[0]!.payload.sandboxId, resumed.sandboxId)
    assert.equal(events[0]!.payload.writerEpoch, resumed.writerEpoch)
    assert.deepEqual(Object.keys(events[0]!.payload).sort(), ["fromWarmPool", "profile", "sandboxId", "writerEpoch"])
    assert.equal(run.sandboxId, resumed.sandboxId)
    assert.equal(run.writerEpoch, resumed.writerEpoch)
    // The runner is told where to fetch the archive, and the files are back.
    assert.equal(f.turns.at(-1)?.restoreUrl, await f.storage.getDownloadUrl(checkpointKey))
    assert.equal(await readFile(join(await f.workspaceFor(sessionId), "notes.md"), "utf8"), "Keep this across the release")

    // A further turn on the same sandbox neither restores nor resumes again.
    await f.send(sessionId, "One more turn")
    assert.ok(!f.turns.at(-1)?.restoreUrl)
    assert.equal((await f.sandboxEvents(sessionId, afterSeq)).length, 1)
  })

  it("survives repeated release and resume cycles, each resume restoring the latest checkpoint", async t => {
    const f = await checkpointFixture(t)
    const sessionId = await f.create("Start work")
    const keys: string[] = []
    for (const round of [1, 2, 3]) {
      await writeFile(join(await f.workspaceFor(sessionId), "round.txt"), `round ${round}`)
      const { checkpointKey } = await f.server.orchestrator.checkpointAndRelease(sessionId)
      keys.push(checkpointKey)
      await f.send(sessionId, `Resume ${round}`)
      assert.equal(f.turns.at(-1)?.restoreUrl, await f.storage.getDownloadUrl(checkpointKey))
      assert.equal(await readFile(join(await f.workspaceFor(sessionId), "round.txt"), "utf8"), `round ${round}`)
    }
    assert.equal(new Set(keys).size, 3, "every checkpoint gets its own key")
    assert.deepEqual((await f.sandboxEvents(sessionId)).map(event => event.kind), [
      "sandbox_allocated",
      "sandbox_checkpointed", "sandbox_released", "sandbox_resumed",
      "sandbox_checkpointed", "sandbox_released", "sandbox_resumed",
      "sandbox_checkpointed", "sandbox_released", "sandbox_resumed",
    ])
  })
})

describe("checkpoint storage helpers", () => {
  it("gives local storage the same file URL for upload and download and creates the upload directory", async t => {
    const directory = await mkdtemp(join(tmpdir(), "moyai-checkpoint-local-"))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_LOCAL_CHECKPOINT_DIR: directory })
    const storage = createCheckpointStorage(config)
    const key = "checkpoints/session-1/epoch-1-1700000000000.tar.gz"

    const download = await storage.getDownloadUrl(key)
    await assert.rejects(access(join(directory, "checkpoints", "session-1")), { code: "ENOENT" }, "a download URL creates nothing")
    const upload = await storage.getUploadUrl(key)

    assert.equal(upload, download)
    assert.equal(fileURLToPath(upload), join(directory, key))
    await access(join(directory, "checkpoints", "session-1"))
    assert.equal(storage.requiresArchive ?? false, false)
    assert.equal(storage.checkpointTransferTimeoutMs, undefined)
  })

  it("keeps web chat uploads out of the bucket and allows only the server's own origin without S3", async () => {
    const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_INTERNAL_URL: "http://moyai.internal.test:8787/base" })
    assert.equal(createUploadBucket(config), undefined)
    assert.deepEqual(await allowedCheckpointOrigins(config), ["http://moyai.internal.test:8787"])
  })

  it("adds the bucket's endpoint to the origins a runner may transfer checkpoints to with S3", async () => {
    const config = loadConfig({
      MOYAI_S3_BUCKET: "checkpoints-bucket", MOYAI_S3_ENDPOINT: "http://minio.test:9000", MOYAI_INTERNAL_URL: "http://moyai.internal.test:8787",
    })
    assert.deepEqual((await allowedCheckpointOrigins(config)).sort(), ["http://minio.test:9000", "http://moyai.internal.test:8787"])
  })

  it("adds the lease renewal window to the abandonment clock only for renewable sandboxes", () => {
    assert.equal(checkpointAbandonedAfterMs({}), CHECKPOINT_RUNNER_BUDGET_MS + CHECKPOINT_RECOVERY_MARGIN_MS)
    assert.equal(
      checkpointAbandonedAfterMs({}, true),
      CHECKPOINT_LEASE_RENEWAL_WINDOW_MS + CHECKPOINT_RUNNER_BUDGET_MS + CHECKPOINT_RECOVERY_MARGIN_MS,
    )
    assert.equal(
      checkpointAbandonedAfterMs({ checkpointTransferTimeoutMs: 1_000 }, true) - checkpointAbandonedAfterMs({}, true), 1_000,
    )
  })
})

import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import Fastify, { type FastifyInstance } from "fastify"
import fastifyRateLimit from "@fastify/rate-limit"
import {
  RunnerApprovalDecisionSchema,
  RunnerCheckpointRequestSchema,
  RunnerRestoreRequestSchema,
  RunnerTurnRequestSchema,
  type RunnerStreamEvent,
} from "@moyai/shared"
import { ActivityTracker, StaleWriterError } from "./activity.js"
import { TurnStream } from "./turn-stream.js"
import { AcpBridge } from "./acp-bridge.js"
import { JobManager } from "./jobs.js"
import { prepareVmWorkspace } from "./vm-setup.js"
import {
  initRunnerTelemetry,
  redactRunnerText,
  registerRunnerHttpTelemetry,
  shutdownRunnerTelemetry,
  withRedactedSecrets,
  withRunnerSpan,
} from "./telemetry.js"
import {
  createWorkspaceBundleFile,
  downloadBundleToFile,
  extractWorkspaceBundleFile,
  uploadBundleFile,
} from "./workspace.js"

export { initRunnerTelemetry, shutdownRunnerTelemetry } from "./telemetry.js"

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value) },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error) },
    )
  })
}

export interface RunnerOptions {
  workspaceDir?: string
  port?: number
  host?: string
}

const SECRET_ENV_KEY_RE = /(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|AUTH)/i

function collectTurnSecrets(req: {
  gatewayApiKey?: string
  gatewayMcpToken?: string
  delegation?: { token?: string }
  hindsight?: { token?: string }
  env?: Record<string, string>
}): string[] {
  const secrets: string[] = []
  if (req.gatewayApiKey) secrets.push(req.gatewayApiKey)
  if (req.gatewayMcpToken) secrets.push(req.gatewayMcpToken)
  if (req.delegation?.token) secrets.push(req.delegation.token)
  if (req.hindsight?.token) secrets.push(req.hindsight.token)
  if (req.env) {
    for (const [key, value] of Object.entries(req.env)) {
      if (SECRET_ENV_KEY_RE.test(key) && value) {
        secrets.push(value)
      }
    }
  }
  return secrets
}

export function createRunnerApp(options: RunnerOptions = {}): FastifyInstance {
  const workspaceDir = options.workspaceDir ?? process.env.MOYAI_WORKSPACE_DIR ?? "/workspace"
  const app = Fastify({ logger: false })
  registerRunnerHttpTelemetry(app, {
    resolveBodyTraceContext: (request) => {
      const body = request.body as { attribution?: { traceparent?: string; tracestate?: string } } | null | undefined
      const attribution = body?.attribution
      if (!attribution?.traceparent) return undefined
      return { traceparent: attribution.traceparent, tracestate: attribution.tracestate }
    },
  })
  void app.register(fastifyRateLimit, { max: 300, timeWindow: "1 minute" })
  const activity = new ActivityTracker()
  const bridge = new AcpBridge()
  const jobs = new JobManager(workspaceDir, activity)
  let lastJobEnv: Record<string, string> = {}
  let turn: TurnStream | undefined
  let restorePending = false
  const started = new Set<string>()
  const decisions = new Map<string, boolean>()

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof StaleWriterError) {
      return reply.status(409).send({ error: err.message, code: "STALE_WRITER" })
    }
    const message = err instanceof Error ? err.message : String(err)
    return reply.status(500).send({ error: message })
  })

  const restoreMarker = join(
    tmpdir(),
    `moyai-restore-pending-${createHash("sha256").update(resolve(workspaceDir)).digest("hex").slice(0, 16)}`,
  )
  const isRestorePending = () => restorePending || existsSync(restoreMarker)

  const activityState = () => ({
    ...activity.getActivity(),
    keepAwakeJobs: jobs.keepAwakeCount(),
    jobs: jobs.list(),
    ...(isRestorePending() ? { needsRestore: true } : {}),
  })

  app.get("/health", async () => ({
    status: "ok",
    role: "moyai-runner",
    workspaceDir,
    activity: activityState(),
  }))

  app.get("/activity", async () => activityState())

  let resetting = false
  app.post("/reset", async (request, reply) => {
    const { bind, release } = (request.body ?? {}) as { bind?: string; release?: string }
    const owner = activity.getActivity().sessionId
    if (resetting || (bind && owner && owner !== bind) || (release && owner !== release)) {
      throw new StaleWriterError("Workspace already reserved or ownership changed")
    }
    activity.reset()
    resetting = true
    try {
      await jobs.stopAll()
      lastJobEnv = {}
      turn = undefined
      restorePending = false
      await rm(restoreMarker, { force: true })
      started.clear()
      decisions.clear()
      await mkdir(workspaceDir, { recursive: true })
      const entries = await readdir(workspaceDir)
      await Promise.all(
        entries.map((entry) => rm(join(workspaceDir, entry), { recursive: true, force: true })),
      )
      if (bind) activity.bind(bind, 0)
      return reply.send({ ok: true })
    } finally {
      resetting = false
    }
  })

  app.post("/restore", async (request, reply) => {
    const parsed = RunnerRestoreRequestSchema.parse(request.body)
    activity.assertEpoch(parsed.sessionId, parsed.writerEpoch)
    const bytes = await withRunnerSpan(
      "moyai.runner.restore",
      { "moyai.session_id": parsed.sessionId, "moyai.writer_epoch": parsed.writerEpoch },
      async (span) => {
        const bundle = await withRunnerSpan(
          "moyai.runner.bundle_download",
          { "moyai.session_id": parsed.sessionId },
          () => downloadBundleToFile(parsed.downloadUrl),
        )
        try {
          span.setAttribute("moyai.checkpoint.bytes", bundle.bytes)
          await withRunnerSpan(
            "moyai.runner.bundle_extract",
            { "moyai.session_id": parsed.sessionId, "moyai.checkpoint.bytes": bundle.bytes },
            () => extractWorkspaceBundleFile(workspaceDir, bundle.filePath),
          )
          return bundle.bytes
        } finally {
          await bundle.cleanup()
        }
      },
    )
    return reply.send({ ok: true, bytes })
  })

  app.post("/checkpoint", async (request, reply) => {
    const parsed = RunnerCheckpointRequestSchema.parse(request.body)
    if (isRestorePending()) {
      throw new StaleWriterError("Workspace restore did not complete")
    }
    activity.assertEpoch(parsed.sessionId, parsed.writerEpoch)
    const bytes = await withRunnerSpan(
      "moyai.runner.checkpoint",
      { "moyai.session_id": parsed.sessionId, "moyai.writer_epoch": parsed.writerEpoch },
      async (span) => {
        const bundle = await withRunnerSpan(
          "moyai.runner.bundle_create",
          { "moyai.session_id": parsed.sessionId },
          () => createWorkspaceBundleFile(workspaceDir, parsed.nativeStatePaths),
        )
        try {
          span.setAttribute("moyai.checkpoint.bytes", bundle.bytes)
          await withRunnerSpan(
            "moyai.runner.bundle_upload",
            { "moyai.session_id": parsed.sessionId, "moyai.checkpoint.bytes": bundle.bytes },
            () => uploadBundleFile(parsed.uploadUrl, bundle.filePath, bundle.bytes),
          )
          return bundle.bytes
        } finally {
          await bundle.cleanup()
        }
      },
    )
    return reply.send({ ok: true, bytes })
  })

  app.post("/turns/:runId/interrupt", async (request, reply) => {
    const { runId } = request.params as { runId: string }
    const interrupted = activity.interruptRun(runId)
    return reply.send({ ok: interrupted })
  })

  app.post("/approvals/:approvalId/decide", async (request, reply) => {
    const { approvalId } = request.params as { approvalId: string }
    const body = RunnerApprovalDecisionSchema.parse({
      ...(request.body as Record<string, unknown>),
      approvalId,
    })
    if (decisions.has(approvalId)) {
      const same = decisions.get(approvalId) === body.approved
      return reply.status(same ? 200 : 409).send({ ok: same })
    }
    const resolved = bridge.resolveApproval(body.approvalId, body.approved, body.reason)
    if (resolved) decisions.set(approvalId, body.approved)
    return reply.status(resolved ? 200 : 404).send({ ok: resolved })
  })

  app.get("/turns/:runId/events", async (request, reply) => {
    const { runId } = request.params as { runId: string }
    const { sessionId, epoch, after } = request.query as Record<string, string>
    if (!turn || turn.runId !== runId || turn.sessionId !== sessionId || turn.epoch !== Number(epoch)) {
      return reply.status(404).send({ error: "Turn unavailable" })
    }
    turn.attach(reply.raw, Number(after))
    reply.hijack()
  })

  const assertLocalJobCaller = (ip: string | undefined): string | null => {
    const normalized = ip ?? ""
    if (normalized !== "127.0.0.1" && normalized !== "::1" && normalized !== "::ffff:127.0.0.1") {
      return "Job endpoints are restricted to local sandbox callers"
    }
    if (!activity.getActivity().sessionId) {
      return "No active session is bound to this workspace"
    }
    return null
  }

  app.get("/jobs", async (request, reply) => {
    const denied = assertLocalJobCaller(request.ip)
    if (denied) return reply.status(403).send({ error: denied })
    return { jobs: jobs.list() }
  })

  app.post("/jobs", async (request, reply) => {
    const denied = assertLocalJobCaller(request.ip)
    if (denied) return reply.status(403).send({ error: denied })
    const body = (request.body ?? {}) as { name?: string; command?: string; cwd?: string; keepAwake?: boolean }
    try {
      const result = await jobs.start(
        {
          name: String(body.name ?? ""),
          command: String(body.command ?? ""),
          cwd: typeof body.cwd === "string" ? body.cwd : undefined,
          keepAwake: body.keepAwake === true,
        },
        lastJobEnv,
      )
      return reply.send(result)
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.get("/jobs/:name/logs", async (request, reply) => {
    const denied = assertLocalJobCaller(request.ip)
    if (denied) return reply.status(403).send({ error: denied })
    const { name } = request.params as { name: string }
    const { lines } = request.query as { lines?: string }
    try {
      return reply.send(jobs.logs(name, Number(lines) || 100))
    } catch (err) {
      return reply.status(404).send({ error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post("/jobs/:name/stop", async (request, reply) => {
    const denied = assertLocalJobCaller(request.ip)
    if (denied) return reply.status(403).send({ error: denied })
    const { name } = request.params as { name: string }
    try {
      return reply.send({ job: await jobs.stop(name) })
    } catch (err) {
      return reply.status(404).send({ error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post("/jobs/:name/restart", async (request, reply) => {
    const denied = assertLocalJobCaller(request.ip)
    if (denied) return reply.status(403).send({ error: denied })
    const { name } = request.params as { name: string }
    try {
      return reply.send({ job: await jobs.restart(name, lastJobEnv) })
    } catch (err) {
      return reply.status(404).send({ error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.delete("/jobs/:name", async (request, reply) => {
    const denied = assertLocalJobCaller(request.ip)
    if (denied) return reply.status(403).send({ error: denied })
    const { name } = request.params as { name: string }
    try {
      await jobs.remove(name)
      return reply.send({ ok: true })
    } catch (err) {
      return reply.status(404).send({ error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post("/turns", async (request, reply) => {
    const parsed = RunnerTurnRequestSchema.parse(request.body)
    if (resetting || started.has(parsed.runId) || activity.getActivity().activeTurns > 0) {
      throw new StaleWriterError("Turn already started or workspace busy")
    }
    if (isRestorePending() && !parsed.restoreUrl) {
      throw new StaleWriterError("Workspace restore did not complete")
    }
    activity.assertEpoch(parsed.sessionId, parsed.writerEpoch)
    const wsRoot = resolve(workspaceDir)
    const files = Object.entries(parsed.workspaceFiles)
    for (const [relPath] of files) {
      if (!resolve(wsRoot, relPath).startsWith(wsRoot + sep)) {
        return reply.status(400).send({ error: `Invalid workspace file path: ${relPath}` })
      }
    }

    // Claim the workspace before the first await, including checkpoint restore.
    const controller = activity.startRun(parsed.runId)
    started.add(parsed.runId)
    decisions.clear()
    const stream = new TurnStream(parsed.runId, parsed.sessionId, parsed.writerEpoch)
    turn = stream
    reply.hijack()
    stream.attach(reply.raw, 0)
    const secrets = [
      ...collectTurnSecrets(parsed),
      ...(parsed.sessionControl?.token ? [parsed.sessionControl.token] : []),
    ]
    let terminal: RunnerStreamEvent | undefined
    const emit = (event: RunnerStreamEvent) => {
      if (event.type === "complete" || event.type === "error") terminal = event
      else stream.emit(event, secrets)
    }

    await withRedactedSecrets(secrets, () =>
      withRunnerSpan(
        "moyai.runner.turn",
        {
          "moyai.session_id": parsed.sessionId,
          "moyai.run_id": parsed.runId,
          "moyai.harness_id": parsed.harness.id,
          "moyai.model_id": parsed.modelId,
          "moyai.writer_epoch": parsed.writerEpoch,
        },
        async () => {
          let restored = false
          if (parsed.restoreUrl) {
            await withRunnerSpan(
              "moyai.runner.restore",
              { "moyai.session_id": parsed.sessionId, "moyai.run_id": parsed.runId },
              async (span) => {
                await mkdir(workspaceDir, { recursive: true })
                const existing = await readdir(workspaceDir)
                if (existing.length === 0) {
                  restorePending = true
                  await writeFile(restoreMarker, "1", "utf8")
                }
                const bundle = await abortable(downloadBundleToFile(parsed.restoreUrl!, controller.signal), controller.signal)
                try {
                  controller.signal.throwIfAborted()
                  span.setAttribute("moyai.checkpoint.bytes", bundle.bytes)
                  if (!restorePending) {
                    restorePending = true
                    await writeFile(restoreMarker, "1", "utf8")
                  }
                  const entries = await readdir(workspaceDir)
                  await Promise.all(
                    entries.map((entry) => rm(join(workspaceDir, entry), { recursive: true, force: true })),
                  )
                  await extractWorkspaceBundleFile(workspaceDir, bundle.filePath)
                  await rm(restoreMarker, { force: true })
                  restorePending = false
                  restored = true
                } finally {
                  await bundle.cleanup()
                }
              },
            )
          }
          controller.signal.throwIfAborted()
          if (files.length > 0) {
            await withRunnerSpan(
              "moyai.runner.workspace_files",
              { "moyai.session_id": parsed.sessionId, "moyai.workspace.file_count": files.length },
              async () => {
                for (const [relPath, content] of files) {
                  const fullPath = resolve(wsRoot, relPath)
                  await mkdir(dirname(fullPath), { recursive: true })
                  await writeFile(fullPath, content, "utf8")
                }
              },
            )
          }
          controller.signal.throwIfAborted()
          const prepared = await prepareVmWorkspace(parsed, workspaceDir, controller.signal, emit)
          lastJobEnv = prepared.env
          let effectiveRequest = parsed
          if (restored) {
            const notice = await jobs.resumeAfterRestore(prepared.env)
            if (notice) {
              emit({ type: "status", message: notice })
              effectiveRequest = { ...parsed, prompt: `${notice}\n\n${parsed.prompt}` }
            }
          }
          controller.signal.throwIfAborted()
          await bridge.runTurn(effectiveRequest, workspaceDir, controller.signal, emit, prepared)
        },
      ),
    )
      .catch((err) => {
        terminal = {
          type: "error",
          message: redactRunnerText(err instanceof Error ? err.message : String(err), secrets),
        }
      })
      .finally(() => {
        activity.finishRun(parsed.runId)
        if (controller.signal.aborted) terminal = { type: "interrupted" }
        stream.emit(terminal ?? { type: "error", message: "Adapter exited without a result" }, secrets)
        stream.finish()
      })
  })

  return app
}

// Start server when run directly
const isMain = import.meta.url === `file://${process.argv[1]}`
if (isMain) {
  initRunnerTelemetry()
  const port = Number(process.env.PORT ?? 8788)
  const host = process.env.HOST ?? "0.0.0.0"
  const app = createRunnerApp()
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.once(sig, () => {
      void app.close().finally(() => shutdownRunnerTelemetry()).finally(() => process.exit(0))
    })
  }
  app.listen({ port, host }).then(() => {
    console.log(`[moyai-runner] listening on http://${host}:${port}`)
  })
}

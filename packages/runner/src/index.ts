import { mkdir, readdir, rm, writeFile } from "node:fs/promises"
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
import {
  extractRunnerTraceContext,
  initRunnerTelemetry,
  registerRunnerHttpTelemetry,
  shutdownRunnerTelemetry,
  withRunnerSpan,
} from "./telemetry.js"
import {
  createWorkspaceBundle,
  downloadBundle,
  extractWorkspaceBundle,
  uploadBundle,
} from "./workspace.js"

export { initRunnerTelemetry, shutdownRunnerTelemetry } from "./telemetry.js"

export interface RunnerOptions {
  workspaceDir?: string
  port?: number
  host?: string
}

export function createRunnerApp(options: RunnerOptions = {}): FastifyInstance {
  const workspaceDir = options.workspaceDir ?? process.env.MOYAI_WORKSPACE_DIR ?? "/workspace"
  const app = Fastify({ logger: false })
  registerRunnerHttpTelemetry(app)
  void app.register(fastifyRateLimit, { max: 300, timeWindow: "1 minute" })
  const activity = new ActivityTracker()
  const bridge = new AcpBridge()
  let turn: TurnStream | undefined
  const started = new Set<string>()
  const decisions = new Map<string, boolean>()

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof StaleWriterError) {
      return reply.status(409).send({ error: err.message, code: "STALE_WRITER" })
    }
    const message = err instanceof Error ? err.message : String(err)
    return reply.status(500).send({ error: message })
  })

  app.get("/health", async () => ({
    status: "ok",
    role: "moyai-runner",
    workspaceDir,
    activity: activity.getActivity(),
  }))

  app.get("/activity", async () => activity.getActivity())

  let resetting = false
  app.post("/reset", async (request, reply) => {
    const { bind, release } = (request.body ?? {}) as { bind?: string; release?: string }
    const owner = activity.getActivity().sessionId
    if (resetting || (bind && owner) || (release && owner !== release)) {
      throw new StaleWriterError("Workspace already reserved or ownership changed")
    }
    activity.reset()
    resetting = true
    try {
      turn = undefined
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
    const bundle = await withRunnerSpan(
      "moyai.runner.restore",
      { "moyai.session_id": parsed.sessionId, "moyai.writer_epoch": parsed.writerEpoch },
      async (span) => {
        const data = await withRunnerSpan(
          "moyai.runner.bundle_download",
          { "moyai.session_id": parsed.sessionId },
          () => downloadBundle(parsed.downloadUrl),
        )
        span.setAttribute("moyai.checkpoint.bytes", data.length)
        await withRunnerSpan(
          "moyai.runner.bundle_extract",
          { "moyai.session_id": parsed.sessionId, "moyai.checkpoint.bytes": data.length },
          () => extractWorkspaceBundle(workspaceDir, data),
        )
        return data
      },
    )
    return reply.send({ ok: true, bytes: bundle.length })
  })

  app.post("/checkpoint", async (request, reply) => {
    const parsed = RunnerCheckpointRequestSchema.parse(request.body)
    activity.assertEpoch(parsed.sessionId, parsed.writerEpoch)
    const bundle = await withRunnerSpan(
      "moyai.runner.checkpoint",
      { "moyai.session_id": parsed.sessionId, "moyai.writer_epoch": parsed.writerEpoch },
      async (span) => {
        const data = await withRunnerSpan(
          "moyai.runner.bundle_create",
          { "moyai.session_id": parsed.sessionId },
          () => createWorkspaceBundle(workspaceDir, parsed.nativeStatePaths),
        )
        span.setAttribute("moyai.checkpoint.bytes", data.length)
        await withRunnerSpan(
          "moyai.runner.bundle_upload",
          { "moyai.session_id": parsed.sessionId, "moyai.checkpoint.bytes": data.length },
          () => uploadBundle(parsed.uploadUrl, data),
        )
        return data
      },
    )
    return reply.send({ ok: true, bytes: bundle.length })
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

  app.post("/turns", async (request, reply) => {
    const parsed = RunnerTurnRequestSchema.parse(request.body)
    if (resetting || started.has(parsed.runId) || !activity.getActivity().canRelease) {
      throw new StaleWriterError("Turn already started or workspace busy")
    }
    activity.assertEpoch(parsed.sessionId, parsed.writerEpoch)

    const parentContext =
      !request.headers.traceparent && parsed.attribution.traceparent
        ? extractRunnerTraceContext(
            undefined,
            parsed.attribution.traceparent,
            parsed.attribution.tracestate,
          )
        : undefined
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
      parsed.gatewayApiKey, parsed.gatewayMcpToken, parsed.delegation?.token, parsed.hindsight?.token,
      parsed.env.GH_TOKEN, parsed.env.GITHUB_TOKEN, parsed.env.ANTHROPIC_API_KEY,
    ].filter((secret): secret is string => Boolean(secret))
    let terminal: RunnerStreamEvent | undefined
    const emit = (event: RunnerStreamEvent) => {
      if (event.type === "complete" || event.type === "error") terminal = event
      else stream.emit(event, secrets)
    }
    await withRunnerSpan(
      "moyai.runner.turn",
      {
        "moyai.session_id": parsed.sessionId,
        "moyai.run_id": parsed.runId,
        "moyai.harness_id": parsed.harness.id,
        "moyai.model_id": parsed.modelId,
        "moyai.writer_epoch": parsed.writerEpoch,
      },
      async () => {
        try {
          if (parsed.restoreUrl) {
            await withRunnerSpan(
              "moyai.runner.restore",
              { "moyai.session_id": parsed.sessionId, "moyai.run_id": parsed.runId },
              async (span) => {
                const bundle = await downloadBundle(parsed.restoreUrl!)
                span.setAttribute("moyai.checkpoint.bytes", bundle.length)
                await extractWorkspaceBundle(workspaceDir, bundle)
              },
            )
          }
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
          await bridge.runTurn(parsed, workspaceDir, controller.signal, emit)
        } catch (err) {
          terminal = { type: "error", message: err instanceof Error ? err.message : String(err) }
          throw err
        } finally {
          activity.finishRun(parsed.runId)
          if (controller.signal.aborted) terminal = { type: "interrupted" }
          stream.emit(terminal ?? { type: "error", message: "Adapter exited without a result" }, secrets)
          stream.finish()
        }
      },
      { parentContext },
    ).catch(() => {
      // Error already emitted over NDJSON stream and recorded on the span.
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
  app.listen({ port, host }).then(() => {
    console.log(`[moyai-runner] listening on http://${host}:${port}`)
    const stop = async () => {
      await app.close()
      await shutdownRunnerTelemetry()
      process.exit(0)
    }
    process.on("SIGINT", stop)
    process.on("SIGTERM", stop)
  })
}

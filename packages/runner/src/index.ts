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
import { AcpBridge } from "./acp-bridge.js"
import {
  extractRunnerTraceContext,
  initRunnerTelemetry,
  redactRunnerText,
  registerRunnerHttpTelemetry,
  shutdownRunnerTelemetry,
  withRedactedSecrets,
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

const SECRET_ENV_KEY_RE = /(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|AUTH)/i

function collectTurnSecrets(req: {
  gatewayApiKey?: string
  gatewayMcpToken?: string
  env?: Record<string, string>
}): string[] {
  const secrets: string[] = []
  if (req.gatewayApiKey) secrets.push(req.gatewayApiKey)
  if (req.gatewayMcpToken) secrets.push(req.gatewayMcpToken)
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
  registerRunnerHttpTelemetry(app)
  void app.register(fastifyRateLimit, { max: 300, timeWindow: "1 minute" })
  const activity = new ActivityTracker()
  const bridge = new AcpBridge()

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

  app.post("/reset", async (_request, reply) => {
    activity.reset()
    await mkdir(workspaceDir, { recursive: true })
    const entries = await readdir(workspaceDir)
    await Promise.all(
      entries.map((entry) => rm(join(workspaceDir, entry), { recursive: true, force: true })),
    )
    return reply.send({ ok: true })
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
    const resolved = bridge.resolveApproval(body.approvalId, body.approved, body.reason)
    return reply.status(resolved ? 200 : 404).send({ ok: resolved })
  })

  app.post("/turns", async (request, reply) => {
    const parsed = RunnerTurnRequestSchema.parse(request.body)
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
    for (const relPath of Object.keys(parsed.workspaceFiles)) {
      const fullPath = resolve(wsRoot, relPath)
      if (!fullPath.startsWith(wsRoot + sep)) {
        return reply.status(400).send({ error: `Invalid workspace file path: ${relPath}` })
      }
    }

    await withRedactedSecrets(collectTurnSecrets(parsed), () =>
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

          const fileEntries = Object.entries(parsed.workspaceFiles)
          if (fileEntries.length > 0) {
            await withRunnerSpan(
              "moyai.runner.workspace_files",
              { "moyai.session_id": parsed.sessionId, "moyai.workspace.file_count": fileEntries.length },
              async () => {
                for (const [relPath, content] of fileEntries) {
                  const fullPath = resolve(wsRoot, relPath)
                  await mkdir(dirname(fullPath), { recursive: true })
                  await writeFile(fullPath, content, "utf8")
                }
              },
            )
          }

          reply.raw.writeHead(200, {
            "content-type": "application/x-ndjson",
            "cache-control": "no-cache",
            connection: "keep-alive",
          })

          const emit = (event: RunnerStreamEvent) => {
            if (!reply.raw.writableEnded) {
              reply.raw.write(JSON.stringify(event) + "\n")
            }
          }

          const controller = activity.startRun(parsed.runId)
          try {
            await bridge.runTurn(parsed, workspaceDir, controller.signal, emit)
          } catch (err) {
            emit({
              type: "error",
              message: redactRunnerText(err instanceof Error ? err.message : String(err)),
            })
            throw err
          } finally {
            activity.finishRun(parsed.runId)
            if (!reply.raw.writableEnded) reply.raw.end()
          }
        },
        { parentContext },
      ),
    ).catch((err) => {
      if (!reply.raw.headersSent) throw err
      // Error already emitted over NDJSON stream and recorded on the span.
    })
    return reply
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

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
  createWorkspaceBundle,
  downloadBundle,
  extractWorkspaceBundle,
  uploadBundle,
} from "./workspace.js"

export interface RunnerOptions {
  workspaceDir?: string
  port?: number
  host?: string
}

export function createRunnerApp(options: RunnerOptions = {}): FastifyInstance {
  const workspaceDir = options.workspaceDir ?? process.env.MOYAI_WORKSPACE_DIR ?? "/workspace"
  const app = Fastify({ logger: false })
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
    const bundle = await downloadBundle(parsed.downloadUrl)
    await extractWorkspaceBundle(workspaceDir, bundle)
    return reply.send({ ok: true, bytes: bundle.length })
  })

  app.post("/checkpoint", async (request, reply) => {
    const parsed = RunnerCheckpointRequestSchema.parse(request.body)
    activity.assertEpoch(parsed.sessionId, parsed.writerEpoch)
    const bundle = await createWorkspaceBundle(workspaceDir, parsed.nativeStatePaths)
    await uploadBundle(parsed.uploadUrl, bundle)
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

    if (parsed.restoreUrl) {
      const bundle = await downloadBundle(parsed.restoreUrl)
      await extractWorkspaceBundle(workspaceDir, bundle)
    }

    const wsRoot = resolve(workspaceDir)
    for (const [relPath, content] of Object.entries(parsed.workspaceFiles)) {
      const fullPath = resolve(wsRoot, relPath)
      if (!fullPath.startsWith(wsRoot + sep)) {
        return reply.status(400).send({ error: `Invalid workspace file path: ${relPath}` })
      }
      await mkdir(dirname(fullPath), { recursive: true })
      await writeFile(fullPath, content, "utf8")
    }

    reply.raw.writeHead(200, {
      "content-type": "application/x-ndjson",
      "cache-control": "no-cache",
      connection: "keep-alive",
    })

    const tokens = [parsed.gatewayMcpToken, parsed.delegation?.token, parsed.hindsight?.token]
      .filter((value): value is string => Boolean(value))
    const emit = (event: RunnerStreamEvent) => {
      if (!reply.raw.writableEnded) {
        const line = JSON.stringify(event, (_key, value) => {
          if (typeof value !== "string") return value
          for (const token of tokens) value = value.replaceAll(token, "[REDACTED]")
          return value
        })
        reply.raw.write(line + "\n")
      }
    }

    const controller = activity.startRun(parsed.runId)
    try {
      await bridge.runTurn(parsed, workspaceDir, controller.signal, emit)
    } catch (err) {
      emit({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      })
    } finally {
      activity.finishRun(parsed.runId)
      if (!reply.raw.writableEnded) reply.raw.end()
    }
    return reply
  })

  return app
}

// Start server when run directly
const isMain = import.meta.url === `file://${process.argv[1]}`
if (isMain) {
  const port = Number(process.env.PORT ?? 8788)
  const host = process.env.HOST ?? "0.0.0.0"
  const app = createRunnerApp()
  app.listen({ port, host }).then(() => {
    console.log(`[moyai-runner] listening on http://${host}:${port}`)
  })
}

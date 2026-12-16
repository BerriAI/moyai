import { createHash, createPublicKey, randomUUID, verify } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import Fastify, { type FastifyInstance } from "fastify"
import fastifyRateLimit from "@fastify/rate-limit"
import {
  RunnerApprovalDecisionSchema,
  RunnerCheckpointRequestSchema,
  RunnerGitPush,
  RunnerRestoreRequestSchema,
  RunnerResetSchema,
  RunnerTurnRequestSchema,
  RUNNER_SCOPED_TURN_CONTENT_TYPE,
  RUNNER_RESET_TTL_MS,
  RUNNER_TURN_INTERRUPTED_HEADER,
  RUNNER_TURN_SCOPE_HEADER,
  WORKSPACE_PREPARATION_TTL_MS,
  workspacePreparationPayload,
  SessionGitBinding,
  type RunnerStreamEvent,
} from "@moyai/shared"
import { ActivityTracker, StaleWriterError } from "./activity.js"
import { TurnStream } from "./turn-stream.js"
import { registerSteering, TurnSteering } from "./steering.js"
import { computerEvents } from "./computer/events.js"
import { slackServer } from "./slack.js"
import { registerSkills } from "./skills.js"
import { registerImages } from "./images.js"
import { registerBackgroundWait } from "./background-wait.js"
import { registerComputer } from "./computer/routes.js"
import { prepareInputs } from "./attachments.js"
import { registerSlackFiles, slackInputs } from "./slack-files.js"
import { prepareWorkspace, workspacePreparationState } from "./workspace-preparation.js"
import { AcpBridge } from "./acp-bridge.js"
import { JobManager } from "./jobs.js"
import { prepareVmWorkspace } from "./vm-setup.js"
import { scopedGitHubTokens } from "./github-credentials.js"
import { GitPushError, pushWorkspaceBranch, workspaceRepositories } from "./session-git.js"
import {
  initRunnerTelemetry,
  redactRunnerError,
  redactRunnerText,
  registerRunnerHttpTelemetry,
  shutdownRunnerTelemetry,
  withRedactedSecrets,
  withRunnerSpan,
} from "./telemetry.js"
import {
  CheckpointObjectMissing,
  createWorkspaceBundle,
  downloadBundle,
  extractWorkspaceBundle,
  uploadBundle,
  checkpointOrigins,
} from "./workspace.js"

export { initRunnerTelemetry, shutdownRunnerTelemetry } from "./telemetry.js"

export interface RunnerOptions {
  workspaceDir?: string
  port?: number
  host?: string
  computer?: boolean
  bindPublicKey?: string
  allowedCheckpointOrigins?: string[]
  preparationTimeoutMs?: number
}

const SECRET_ENV_KEY_RE = /(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|AUTH|DATABASE_URL|DB_URL)/i

function isEnvironmentSecret(key: string, value: string | undefined): value is string {
  return SECRET_ENV_KEY_RE.test(key) && typeof value === "string"
    && value.length >= 4 && !/^(true|false)$/i.test(value)
}

const WORKSPACE_PREPARATION_CLOCK_SKEW_MS = 5_000

function collectTurnSecrets(req: {
  gatewayApiKey?: string
  gatewayMcpToken?: string
  gatewayImageToken?: string
  skills?: { token: string }
  computerKey?: string
  steeringKey?: string
  slackToken?: string
  delegation?: { token?: string }
  sessionLookup?: { token?: string }
  hindsight?: { token?: string }
  env?: Record<string, string>
}): string[] {
  const secrets: string[] = []
  if (req.gatewayApiKey) secrets.push(req.gatewayApiKey)
  if (req.gatewayMcpToken) secrets.push(req.gatewayMcpToken)
  if (req.gatewayImageToken) secrets.push(req.gatewayImageToken)
  if (req.skills) secrets.push(req.skills.token)
  if (req.computerKey) secrets.push(req.computerKey)
  if (req.steeringKey) secrets.push(req.steeringKey)
  if (req.slackToken) secrets.push(req.slackToken)
  if (req.delegation?.token) secrets.push(req.delegation.token)
  if (req.sessionLookup?.token) secrets.push(req.sessionLookup.token)
  if (req.hindsight?.token) secrets.push(req.hindsight.token)
  for (const [key, value] of Object.entries(process.env)) {
    if (isEnvironmentSecret(key, value)) secrets.push(value)
  }
  if (req.env) {
    secrets.push(...scopedGitHubTokens(req.env.MOYAI_GITHUB_REPO_TOKENS))
    for (const [key, value] of Object.entries(req.env)) {
      if (isEnvironmentSecret(key, value)) {
        secrets.push(value)
      }
    }
  }
  return secrets
}

export function createRunnerApp(options: RunnerOptions = {}): FastifyInstance {
  const workspaceDir = options.workspaceDir ?? process.env.MOYAI_WORKSPACE_DIR ?? "/workspace"
  const publicPem = options.bindPublicKey ?? process.env.MOYAI_RUNNER_BIND_PUBLIC_KEY
  const publicKey = publicPem ? createPublicKey(publicPem) : undefined
  if (publicKey && publicKey.asymmetricKeyType !== "ed25519") throw new Error("Runner bind key must be Ed25519")
  const configuredOrigins = checkpointOrigins(options.allowedCheckpointOrigins ??
    (process.env.MOYAI_ALLOWED_CHECKPOINT_ORIGINS?.split(",") ?? []))
  let allowedOrigins = configuredOrigins
  const resetChallenge = randomUUID()
  const usedResetNonces = new Map<string, number>()
  const app = Fastify({ logger: false })
  app.addContentTypeParser(RUNNER_SCOPED_TURN_CONTENT_TYPE, { parseAs: "string" }, app.getDefaultJsonParser("error", "error"))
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
  const sandboxId = process.env.OPENSANDBOX_ID
  const bridge = new AcpBridge()
  const jobs = new JobManager(workspaceDir, activity)
  let lastJobEnv: Record<string, string> = {}
  const skills = registerSkills(app)
  const images = registerImages(app, workspaceDir)
  const waits = registerBackgroundWait(app, workspaceDir)
  const computer = (options.computer ?? process.env.MOYAI_COMPUTER_ENABLED === "true") ? registerComputer(app) : undefined
  const attachments = registerSlackFiles(app, workspaceDir, computer?.readCapture)
  let turn: TurnStream | undefined
  let steering: TurnSteering | undefined
  registerSteering(app, () => steering)
  let turnAdmissionScope = randomUUID()
  let restorePending = false
  const admissions = new Map<string, "started" | "interrupted">()
  const decisions = new Map<string, boolean>()
  const sandboxShutdown = new Error("Sandbox runner is shutting down")
  type AttachBinding = { runId: string; sessionId: string; writerEpoch: number }
  let preparedMcp: { binding: AttachBinding; slackToken: string; files: ReturnType<typeof attachments.begin>;
    attached: Promise<{ attached: boolean; servers: string[] }>;
    expiry: ReturnType<typeof setTimeout>; cancel: AbortController } | undefined
  const matchesAttach = (a: AttachBinding, b: AttachBinding) =>
    a.runId === b.runId && a.sessionId === b.sessionId && a.writerEpoch === b.writerEpoch
  const dropPreparedMcp = async (pending: NonNullable<typeof preparedMcp>) => {
    clearTimeout(pending.expiry)
    pending.cancel.abort()
    try { return await bridge.cancelEarlyAttach(pending.binding) }
    finally { if (preparedMcp === pending) preparedMcp = undefined }
  }

  app.addHook("preClose", async () => {
    if (turn) activity.interruptRun(turn.runId, sandboxShutdown)
    if (preparedMcp) await dropPreparedMcp(preparedMcp)
    await jobs.stopAll()
    await bridge.close()
  })

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof StaleWriterError) {
      return reply.status(409).send({ error: err.message, code: "STALE_WRITER" })
    }
    if ((err as { statusCode?: number }).statusCode === 409) {
      return reply.status(409).send({ error: "The desktop is in use or has changed." })
    }
    const message = err instanceof Error ? err.message : String(err)
    return reply.status(500).send({ error: message })
  })

  const restoreMarker = join(
    tmpdir(),
    `moyai-restore-pending-${createHash("sha256").update(resolve(workspaceDir)).digest("hex").slice(0, 16)}`,
  )
  const isRestorePending = () => restorePending || existsSync(restoreMarker)

  const activityState = () => {
    const state = activity.getActivity()
    const keepAwakeJobs = jobs.keepAwakeCount()
    return {
      ...state,
      keepAwakeJobs,
      jobs: jobs.list(),
      ...(sandboxId && { sandboxId }),
      turnAdmissionScope,
      ...(publicKey && { supportsWorkspacePreparation: true }),
      ...(isRestorePending() ? { needsRestore: true } : {}),
      ...(process.env.MOYAI_ACP_PREWARM === "true" && { supportsPreparedMcpAttach: true }),
      // A viewer or keep-awake job keeps this sandbox alive without blocking the next chat turn.
      ...(computer?.busy && state.canRelease ? { canRelease: false, canStartTurn: true, reason: "The desktop is in use" } : {}),
      ...(keepAwakeJobs > 0 && state.activeTurns === 0 ? { canStartTurn: true } : {}),
    }
  }

  app.get("/health", async () => ({
    status: "ok",
    role: "moyai-runner",
    workspaceDir,
    activity: activityState(),
  }))

  app.get("/activity", async () => activityState())

  let resetting = false
  app.post("/acp/prewarm", async (_request, reply) => {
    if (process.env.MOYAI_ACP_PREWARM !== "true") return reply.code(404).send()
    const state = activity.getActivity()
    if (resetting || state.sessionId || !state.canRelease || isRestorePending()) {
      throw new StaleWriterError("Workspace already reserved or busy")
    }
    resetting = true
    try {
      // An idle sandbox has no turn grants yet. Keep the default spawn environment.
      const prewarmed = await bridge.prewarm(workspaceDir, false, AbortSignal.timeout(18_000), ["claude-code", "codex"])
      return { prewarmed }
    } finally {
      resetting = false
    }
  })

  app.post("/acp/prepared-mcp-attach", async (request, reply) => {
    const state = activity.getActivity()
    if (resetting || preparedMcp || !state.canRelease || isRestorePending()) {
      return { attached: false, servers: [] }
    }
    const body = request.body as {
      runId?: unknown; sessionId?: unknown; writerEpoch?: unknown
      gatewayBaseUrl?: unknown; gatewayMcpToken?: unknown; slackToken?: unknown
      admissionScope?: unknown
    } | null | undefined
    if (!body || typeof body.runId !== "string" || !body.runId
        || typeof body.sessionId !== "string" || !body.sessionId
        || typeof body.writerEpoch !== "number" || !Number.isSafeInteger(body.writerEpoch)
        || typeof body.gatewayBaseUrl !== "string" || !body.gatewayBaseUrl) {
      return reply.status(400).send({ error: "Invalid request" })
    }
    // Admission scope is required: fence to the reservation scope established by the server's
    // activity probe. If the runner has reset since then, or the scope is missing, refuse.
    if (body.admissionScope !== turnAdmissionScope || admissions.has(body.runId) ||
        (state.sessionId !== null && state.sessionId !== body.sessionId) || state.writerEpoch > body.writerEpoch) {
      return { attached: false, servers: [] }
    }
    if (typeof body.slackToken !== "string" || !body.slackToken) {
      return reply.status(400).send({ error: "Invalid Slack grant" })
    }
    const slack = slackServer(body.slackToken)
    if (!slack) return { attached: false, servers: [] }
    const binding = { runId: body.runId, sessionId: body.sessionId, writerEpoch: body.writerEpoch }
    const cancel = new AbortController()
    const files = attachments.begin(slack, cancel.signal)
    const pending = {
      binding, slackToken: body.slackToken, files, cancel,
      attached: bridge.earlyAttachPreparedMcp({
        ...binding,
        gatewayBaseUrl: body.gatewayBaseUrl,
        gatewayMcpToken: typeof body.gatewayMcpToken === "string" ? body.gatewayMcpToken : undefined,
        slack, slackFiles: files,
      }),
      expiry: setTimeout(() => { void dropPreparedMcp(pending) }, 30_000).unref(),
    }
    preparedMcp = pending
    try {
      const result = await pending.attached
      if (!result.attached && preparedMcp === pending) await dropPreparedMcp(pending)
      return result
    } catch (error) {
      if (preparedMcp === pending) await dropPreparedMcp(pending)
      throw error
    }
  })

  app.delete("/acp/prepared-mcp-attach", async (request, reply) => {
    const body = request.body as {
      runId?: unknown; sessionId?: unknown; writerEpoch?: unknown; admissionScope?: unknown
    } | null | undefined
    if (!body || typeof body.runId !== "string" || !body.runId
        || typeof body.sessionId !== "string" || !body.sessionId
        || typeof body.writerEpoch !== "number" || !Number.isSafeInteger(body.writerEpoch)) {
      return reply.status(400).send({ error: "Invalid request" })
    }
    // Require scope on DELETE: a cancel from the wrong server must not dispose a live entry.
    if (typeof body.admissionScope !== "string" || body.admissionScope !== turnAdmissionScope) {
      return reply.status(409).send({ error: "Runner turn admission scope changed" })
    }
    const binding = { runId: body.runId, sessionId: body.sessionId, writerEpoch: body.writerEpoch }
    if ((preparedMcp?.binding.runId === binding.runId && !matchesAttach(preparedMcp.binding, binding)) ||
        (turn?.runId === binding.runId && (turn.sessionId !== binding.sessionId || turn.epoch !== binding.writerEpoch))) {
      return reply.status(409).send({ error: "Prepared turn binding changed" })
    }
    if (!admissions.has(binding.runId)) admissions.set(binding.runId, "interrupted")
    if (turn?.runId === binding.runId && turn.sessionId === binding.sessionId && turn.epoch === binding.writerEpoch) {
      activity.interruptRun(binding.runId)
    }
    return preparedMcp && matchesAttach(preparedMcp.binding, binding)
      ? dropPreparedMcp(preparedMcp) : bridge.cancelEarlyAttach(binding)
  })

  let pushing = false
  const ownsGitWorkspace = (sessionId: string, writerEpoch: number) => {
    const state = activity.getActivity()
    return !resetting && !isRestorePending() && state.sessionId === sessionId && state.writerEpoch === writerEpoch
  }

  app.get("/git", async (request, reply) => {
    const query = request.query as { sessionId?: string; writerEpoch?: string; path?: unknown }
    const parsed = SessionGitBinding.safeParse({ ...query, writerEpoch: Number(query.writerEpoch) })
    if (!parsed.success) return reply.status(400).send({ error: "Invalid workspace binding." })
    if (query.path !== undefined && typeof query.path !== "string") return reply.status(400).send({ error: "Invalid checkout path." })
    const { sessionId, writerEpoch } = parsed.data
    if (!ownsGitWorkspace(sessionId, writerEpoch)) throw new StaleWriterError("The workspace changed. Try again.")
    const status = await workspaceRepositories(resolve(workspaceDir), query.path)
    if (!ownsGitWorkspace(sessionId, writerEpoch)) throw new StaleWriterError("The workspace changed. Try again.")
    if (query.path !== undefined && status.truncated) {
      return reply.status(503).send({ error: "Couldn't read the checkout's Git status; try again." })
    }
    return status
  })

  app.post("/git/push", async (request, reply) => {
    const parsed = RunnerGitPush.safeParse(request.body)
    if (!parsed.success) return reply.status(400).send({ error: "Invalid branch push request." })
    if (!ownsGitWorkspace(parsed.data.sessionId, parsed.data.writerEpoch) ||
        !activity.getActivity().canRelease || computer?.busy) {
      throw new StaleWriterError("Wait for the session to finish working before opening a pull request.")
    }
    pushing = true
    const operation = "git-push"
    activity.startRun(operation)
    try {
      await pushWorkspaceBranch(resolve(workspaceDir), parsed.data)
      return { ok: true }
    } catch (error) {
      if (error instanceof GitPushError) return reply.status(error.statusCode).send({ error: error.message })
      return reply.status(502).send({ error: "The workspace branch could not be pushed." })
    } finally {
      pushing = false
      activity.finishRun(operation)
    }
  })

  app.get("/reset/challenge", async (_request, reply) => {
    if (!publicKey) return reply.code(404).send()
    return reply.header("cache-control", "no-store").send({ challenge: resetChallenge })
  })

  app.post("/reset", async (request, reply) => {
    const { payload, signature } = (request.body ?? {}) as { payload?: unknown; signature?: unknown }
    const deny = () => reply.code(401).send({ error: "Invalid runner reset authorization" })
    if (!publicKey || typeof payload !== "string" || typeof signature !== "string" ||
        !/^[\w-]{86}$/.test(signature) || !verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, "base64url"))) return deny()
    let input: unknown
    try { input = JSON.parse(payload) } catch { return deny() }
    const result = RunnerResetSchema.safeParse(input)
    const now = Date.now()
    if (!result.success || result.data.challenge !== resetChallenge ||
        result.data.expiresAt <= now || result.data.expiresAt > now + RUNNER_RESET_TTL_MS) return deny()
    const { action, sessionId, origins, nonce, expiresAt } = result.data
    for (const [priorNonce, expiry] of usedResetNonces) {
      if (expiry <= now) usedResetNonces.delete(priorNonce)
    }
    if (usedResetNonces.has(nonce)) return deny()
    usedResetNonces.set(nonce, expiresAt)
    const nextOrigins = action === "bind" ? checkpointOrigins(origins) : configuredOrigins
    const bind = action === "bind" ? sessionId : undefined
    const release = action === "release" ? sessionId : undefined
    const owner = activity.getActivity().sessionId
    if (resetting || (bind && owner && owner !== bind) || (release && owner !== release)) {
      throw new StaleWriterError("Workspace already reserved or ownership changed")
    }
    if (!release && computer?.busy) throw new StaleWriterError("The desktop is in use")
    activity.reset()
    turnAdmissionScope = randomUUID()
    resetting = true
    try {
      if (preparedMcp) await dropPreparedMcp(preparedMcp)
      await jobs.stopAll()
      lastJobEnv = {}
      const tmpEntries = await readdir(tmpdir()).catch(() => [])
      await Promise.all(
        tmpEntries
          .filter((entry) => entry.startsWith("moyai-control-token-"))
          .map((entry) => rm(join(tmpdir(), entry), { recursive: true, force: true })),
      )
      await bridge.clear()
      await computer?.reset()
      turn = undefined
      steering = undefined
      restorePending = false
      await rm(restoreMarker, { force: true })
      admissions.clear()
      decisions.clear()
      await mkdir(workspaceDir, { recursive: true })
      const entries = await readdir(workspaceDir)
      await Promise.all(
        entries.map((entry) => rm(join(workspaceDir, entry), { recursive: true, force: true })),
      )
      if (bind) activity.bind(bind, 0)
      allowedOrigins = nextOrigins
      return reply.send({ ok: true })
    } finally {
      resetting = false
    }
  })

  app.post("/restore", async (request, reply) => {
    if (pushing) throw new StaleWriterError("A branch push is in progress.")
    const parsed = RunnerRestoreRequestSchema.parse(request.body)
    if (resetting || !activity.getActivity().canRelease) throw new StaleWriterError("Workspace busy")
    activity.assertEpoch(parsed.sessionId, parsed.writerEpoch)
    resetting = true
    try {
      if (preparedMcp) await dropPreparedMcp(preparedMcp)
      await bridge.clear()
      await rm(join(workspaceDir, workspacePreparationState), { recursive: true, force: true })
      const bytes = await withRunnerSpan(
        "moyai.runner.restore",
        { "moyai.session_id": parsed.sessionId, "moyai.writer_epoch": parsed.writerEpoch },
        async (span) => {
          return downloadBundle(parsed.downloadUrl, allowedOrigins, async bundle => {
            span.setAttribute("moyai.checkpoint.bytes", bundle.bytes)
            await withRunnerSpan(
              "moyai.runner.bundle_extract",
              { "moyai.session_id": parsed.sessionId, "moyai.checkpoint.bytes": bundle.bytes },
              () => extractWorkspaceBundle(workspaceDir, bundle),
            )
            return bundle.bytes
          })
        },
      )
      return reply.send({ ok: true, bytes })
    } finally {
      resetting = false
    }
  })

  app.post("/checkpoint", async (request, reply) => {
    const receivedAt = performance.now()
    if (pushing) throw new StaleWriterError("The workspace is busy.")
    const parsed = RunnerCheckpointRequestSchema.parse(request.body)
    const archiveDeadline = parsed.archiveBudgetMs === undefined ? undefined : receivedAt + parsed.archiveBudgetMs
    if (resetting || !activity.getActivity().canRelease) throw new StaleWriterError("Workspace busy")
    if (computer?.busy) throw new StaleWriterError("The desktop is in use")
    if (isRestorePending()) {
      throw new StaleWriterError("Workspace restore did not complete")
    }
    activity.assertEpoch(parsed.sessionId, parsed.writerEpoch)
    resetting = true
    try {
      if (preparedMcp) await dropPreparedMcp(preparedMcp)
      await bridge.clear()
      const bytes = await withRunnerSpan(
        "moyai.runner.checkpoint",
        { "moyai.session_id": parsed.sessionId, "moyai.writer_epoch": parsed.writerEpoch },
        async (span) => {
          return createWorkspaceBundle(workspaceDir, parsed.nativeStatePaths, async bundle => {
            span.setAttribute("moyai.checkpoint.bytes", bundle.bytes)
            await withRunnerSpan(
              "moyai.runner.bundle_upload",
              { "moyai.session_id": parsed.sessionId, "moyai.checkpoint.bytes": bundle.bytes },
              () => uploadBundle(parsed.uploadUrl, bundle, allowedOrigins),
            )
            return bundle.bytes
          }, archiveDeadline)
        },
      )
      return reply.send({ ok: true, bytes })
    } finally {
      resetting = false
    }
  })

  app.post("/turns/:runId/interrupt", async (request, reply) => {
    const { runId } = request.params as { runId: string }
    if (!admissions.has(runId)) admissions.set(runId, "interrupted")
    const interrupted = activity.interruptRun(runId)
    if (preparedMcp?.binding.runId === runId) {
      await dropPreparedMcp(preparedMcp)
      return reply.send({ ok: true })
    }
    if (!interrupted && turn?.runId === runId) {
      const result = turn.completedResult()
      if (result !== undefined) return reply.send({ ok: false, result, nativeSessionId: turn.nativeSessionId() })
    }
    // The ack is a fence: callers persist retryable failures on it and the user's
    // retry turn must be admissible, so it cannot precede the workspace release.
    if (interrupted) await activity.whenReleased(runId)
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
    const scope = request.headers[RUNNER_TURN_SCOPE_HEADER]
    if (scope !== undefined && scope !== turnAdmissionScope) {
      throw new StaleWriterError("Runner turn admission scope changed")
    }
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
    const scope = request.headers[RUNNER_TURN_SCOPE_HEADER]
    const scoped = request.headers["content-type"] === RUNNER_SCOPED_TURN_CONTENT_TYPE
    if (resetting || ((scoped || scope !== undefined) && scope !== turnAdmissionScope)) {
      throw new StaleWriterError("Runner turn admission scope changed")
    }
    if (scope && turn?.runId === parsed.runId && turn.sessionId === parsed.sessionId && turn.epoch === parsed.writerEpoch) {
      const state = activity.getActivity()
      if (state.sessionId !== parsed.sessionId || state.writerEpoch !== parsed.writerEpoch) {
        throw new StaleWriterError("Workspace ownership changed")
      }
      turn.attach(reply.raw, 0)
      return reply.hijack()
    }
    const preparation = parsed.workspacePreparation
    if (preparation) {
      const now = Date.now()
      if (!publicKey || !scoped || typeof scope !== "string" ||
          preparation.expiresAt <= now || preparation.expiresAt > now + WORKSPACE_PREPARATION_TTL_MS + WORKSPACE_PREPARATION_CLOCK_SKEW_MS ||
          !verify(null, workspacePreparationPayload(parsed, scope, preparation.commands, preparation.expiresAt),
            publicKey, Buffer.from(preparation.signature, "base64url"))) {
        return reply.code(401).send({ error: "Invalid workspace preparation authorization" })
      }
    }
    const admission = admissions.get(parsed.runId)
    if (admission === "interrupted") {
      return reply.header(RUNNER_TURN_INTERRUPTED_HEADER, "true").status(409).send({ error: "Turn interrupted before admission" })
    }
    if (admission || activity.getActivity().activeTurns > 0) {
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
    admissions.set(parsed.runId, "started")
    const pending = preparedMcp
    const reuseFiles = Boolean(pending && scope === turnAdmissionScope && matchesAttach(pending.binding, parsed) &&
      !pending.cancel.signal.aborted && pending.slackToken === parsed.slackToken && !parsed.restoreUrl &&
      parsed.harness.id === "claude-code" && !parsed.nativeSessionId)
    if (reuseFiles && pending) {
      clearTimeout(pending.expiry)
      controller.signal.addEventListener("abort", () => pending.cancel.abort(), { once: true })
    }
    decisions.clear()
    const stream = new TurnStream(parsed.runId, parsed.sessionId, parsed.writerEpoch)
    const slack = slackServer(parsed.slackToken)
    const prepare = prepareInputs(wsRoot, controller.signal, slack && slackInputs(slack))
    const input = new TurnSteering({
      runId: parsed.runId, sessionId: parsed.sessionId, writerEpoch: parsed.writerEpoch, steeringKey: parsed.steeringKey,
    }, prepare)
    steering = input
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
          let workspaceLost = false
          let restored = false
          if (pending && !reuseFiles) await dropPreparedMcp(pending)
          if (parsed.restoreUrl) {
            await bridge.clear()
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
                const restore = async (extract?: () => Promise<void>) => {
                  controller.signal.throwIfAborted()
                  if (!restorePending) {
                    restorePending = true
                    await writeFile(restoreMarker, "1", "utf8")
                  }
                  const entries = await readdir(workspaceDir)
                  await Promise.all(
                    entries.map((entry) => rm(join(workspaceDir, entry), { recursive: true, force: true })),
                  )
                  await extract?.()
                  await rm(restoreMarker, { force: true })
                  restorePending = false
                  restored = true
                }
                try {
                  await downloadBundle(parsed.restoreUrl!, allowedOrigins, async bundle => {
                    span.setAttribute("moyai.checkpoint.bytes", bundle.bytes)
                    await restore(() => extractWorkspaceBundle(workspaceDir, bundle))
                  }, controller.signal)
                } catch (error) {
                  if (!(error instanceof CheckpointObjectMissing)) throw error
                  await restore()
                  workspaceLost = true
                  emit({
                    type: "status",
                    code: "checkpoint_missing",
                    message: "Workspace lost: the saved checkpoint could not be found. This turn is continuing in a fresh workspace.",
                  })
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
          const preparationNotice = await prepareWorkspace(parsed, wsRoot, controller.signal, emit, options.preparationTimeoutMs)
          if (preparationNotice) parsed.prompt = `${preparationNotice}\n\nCurrent request:\n${parsed.prompt}`
          controller.signal.throwIfAborted()
          const needsVmSetup = Boolean(
            parsed.sessionControl ||
            parsed.setupScripts?.organization?.trim() ||
            parsed.setupScripts?.personal?.trim() ||
            parsed.harness.installScript?.trim() ||
            (parsed.harness.scope && parsed.harness.scope !== "builtin"),
          )
          if (needsVmSetup) {
            const vmPrepared = await prepareVmWorkspace(parsed, wsRoot, controller.signal, emit)
            lastJobEnv = vmPrepared.env
            if (restored) {
              const jobNotice = await jobs.resumeAfterRestore(vmPrepared.env)
              if (jobNotice) {
                emit({ type: "status", message: jobNotice })
                parsed.prompt = `${jobNotice}\n\n${parsed.prompt}`
              }
            }
            parsed.env = { ...vmPrepared.env, ...parsed.env }
            if (vmPrepared.instructionsText) {
              parsed.workspaceInstructions = [parsed.workspaceInstructions, vmPrepared.instructionsText].filter(Boolean).join("\n\n")
            }
          }
          controller.signal.throwIfAborted()
          const additionalServers: Record<string, { url: string; token: string }> = {}
          const prepared = await skills.begin(parsed, controller.signal)
          if (slack) {
            additionalServers.slack = slack
            let files
            if (reuseFiles && pending) {
              const attached = await pending.attached.then(result => result.attached, () => false)
              if (attached && !pending.cancel.signal.aborted) files = pending.files
              else await dropPreparedMcp(pending)
            }
            controller.signal.throwIfAborted()
            files ??= attachments.begin(slack, controller.signal)
            if (files) additionalServers.slack_files = files
          }
          controller.signal.throwIfAborted()
          const imageServer = images.begin(parsed, controller.signal, emit)
          if (imageServer) additionalServers.images = imageServer
          delete parsed.gatewayImageToken
          const waitServer = waits.begin(controller.signal)
          if (waitServer) additionalServers.wait = waitServer
          const local = computer?.begin(parsed, controller.signal)
          const tokens = [local, prepared?.skillServer, ...Object.values(additionalServers)].flatMap(server => server ? [server.token] : [])
          secrets.push(...tokens)
          const inputs = parsed.inputFiles ? await prepare(prepared?.prompt ?? parsed.prompt, parsed.inputFiles) : undefined
          const turn = { ...parsed, ...prepared, ...inputs, skills: undefined, computer: local, additionalServers, steering: input,
            ...(workspaceLost ? { nativeSessionId: null } : {}) }
          await withRedactedSecrets(tokens, () =>
            bridge.runTurn(turn, workspaceDir, controller.signal, local ? computerEvents(emit) : emit, secret => secrets.push(secret))
              .catch(error => { throw redactRunnerError(error) }),
          )
        },
      ),
    )
      .catch((err) => {
        terminal = {
          type: "error",
          message: redactRunnerText(err instanceof Error ? err.message : String(err), secrets),
        }
      })
      .finally(() => images.end())
      .finally(() => waits.end())
      .finally(async () => {
        await input.disconnect()
        await skills.end().catch(() => {
          stream.emit({ type: "status", message: "Could not remove temporary skill files." }, secrets)
        })
        if (pending && preparedMcp === pending) await dropPreparedMcp(pending)
        attachments.end()
        await computer?.end().catch(() => {
          stream.emit({ type: "status", message: "Could not finish the screen recording." }, secrets)
        })
        if (controller.signal.aborted) {
          terminal = { type: "interrupted", ...(controller.signal.reason === sandboxShutdown ? { reason: "sandbox_shutdown" } : {}) }
        }
        try {
          stream.emit(terminal ?? { type: "error", message: "Adapter exited without a result" }, secrets)
          stream.finish()
        } finally {
          activity.finishRun(parsed.runId)
        }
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

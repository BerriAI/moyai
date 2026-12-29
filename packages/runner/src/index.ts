import { createHash, createPublicKey, randomUUID, timingSafeEqual, verify } from "node:crypto"
import { execFile } from "node:child_process"
import { AsyncLocalStorage } from "node:async_hooks"
import { lstatSync, realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { mkdir, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import Fastify, { type FastifyInstance } from "fastify"
import fastifyRateLimit from "@fastify/rate-limit"
import websocket from "@fastify/websocket"
import { trace } from "@opentelemetry/api"
import {
  RunnerApprovalDecisionSchema,
  TEST_PASSWORD_TOOL,
  RunnerCheckpointRequestSchema,
  RunnerGitPush,
  RunnerGitRebase,
  RunnerLocalHandoff,
  type RunnerGitCheckoutMismatch,
  type RunnerGitPushConflictReason,
  RunnerRestoreRequestSchema,
  RunnerResetSchema,
  RunnerTurnRequestSchema,
  RUNNER_ADMISSION_SCOPE_MISMATCH,
  RUNNER_BOOT_ID_HEADER,
  RUNNER_BUSY_CODE,
  RUNNER_SCOPED_TURN_CONTENT_TYPE,
  RUNNER_RESET_TTL_MS,
  RUNNER_SANDBOX_ID_HEADER,
  RUNNER_TURN_INTERRUPTED_HEADER,
  RUNNER_TURN_SCOPE_HEADER,
  WORKSPACE_PREPARATION_TTL_MS,
  automationConditionPayload,
  workspacePreparationPayload,
  hasVisibleText,
  CHECKPOINT_ARCHIVE_DEADLINE_EXCEEDED,
  toolFirstProgressMessage,
  SessionGitBinding,
  SESSION_WORKSPACE_LIMITS,
  type RunnerStreamEvent,
  type RunnerTurnRequest,
} from "@moyai/shared"
import { ActivityTracker, StaleWriterError } from "./activity.js"
import { agentIsolation, browserUid, isolatedHarness, resetAgent, resetBrowser, signalIsolatedHarness } from "./agent-isolation.js"
import { enforceSudoPolicy } from "./sudo-guard.js"
import { TurnStream } from "./turn-stream.js"
import { registerSteering, TurnSteering } from "./steering.js"
import { computerEvents } from "./computer/events.js"
import { slackServer } from "./slack.js"
import { registerSkills } from "./skills.js"
import { registerImages } from "./images.js"
import { publicationsPath, registerPublications } from "./publications.js"
import { registerRunnerPreview } from "./preview.js"
import { registerOnePassword } from "./onepassword.js"
import { registerBackgroundWait } from "./background-wait.js"
import { registerComputer } from "./computer/routes.js"
import { registerLocalComputer } from "./local-computer.js"
import { prepareInputs, uploadReader, type ReadCapture } from "./attachments.js"
import { registerSlackFiles, slackInputs } from "./slack-files.js"
import { harnessSettingsWrites } from "./harness-settings.js"
import { prepareWorkspace, runAutomationCondition, workspacePreparationState } from "./workspace-preparation.js"
import { AcpBridge, repositoryCwd } from "./acp-bridge.js"
import { replaceWorkspaceFile, resolveProject, RUNNER_ACCESS_KEY_HEADER, validAccessKey, WORKSPACE_MARKER } from "./local-project.js"
import { startMemoryMonitor } from "./memory-monitor.js"
import { startOomGuard } from "./oom-guard.js"
import { registerAcpServer } from "./acp-server.js"
import { scopedGitHubTokens } from "./github-credentials.js"
import { WorkloadIdentityLease } from "./workload-identity.js"
import { checkoutChanges, exportLocalHandoff, GitPatchError, GitPushError, pushWorkspaceBranch, rebaseWorkspaceBranch, workspaceFilePatch, workspaceRepositories } from "./session-git.js"
import { sendFile } from "./file-response.js"
import { listWorkspaceDirectory, openWorkspaceMedia, readWorkspaceFile, WorkspaceReadError } from "./workspace-files.js"
import {
  addRedactedSecret,
  initRunnerTelemetry,
  redactRunnerError,
  redactRunnerText,
  registerRunnerHttpTelemetry,
  shutdownRunnerTelemetry,
  withRedactedSecrets,
  withRunnerSpan,
} from "./telemetry.js"
import {
  CheckpointArchiveDeadlineExceeded,
  CheckpointObjectMissing,
  checkpointOmissionsNotice,
  clearWorkspace,
  createWorkspaceBundle,
  downloadBundle,
  extractWorkspaceBundle,
  extractWorkspaceStream,
  streamBundle,
  uploadBundle,
  checkpointOrigins,
} from "./workspace.js"

export { initRunnerTelemetry, shutdownRunnerTelemetry } from "./telemetry.js"

export interface ComputerHandle {
  readonly busy: boolean
  readonly hasHumanControl: boolean
  helperPids(): Iterable<number>
  readCapture: ReadCapture
  reset(): Promise<void>
  begin(req: RunnerTurnRequest, signal: AbortSignal): { url: string; token: string } | undefined
  end(): Promise<void>
}

export interface RunnerOptions {
  workspaceDir?: string
  /** Work in this folder on the person's own computer. The runner never empties, restores or uploads it. */
  projectDir?: string
  /** Require this key on every request except the harness's own MCP calls, which carry a turn token. */
  accessKey?: string
  port?: number
  host?: string
  computer?: boolean
  bindPublicKey?: string
  allowedCheckpointOrigins?: string[]
  /**
   * The runner serves a person's own machine instead of a sandbox: it only answers
   * loopback requests, and the workspace folder outlives it. Defaults to MOYAI_RUNNER_LOCAL.
   */
  local?: boolean
  /** The `x-moyai-local-key` header a local runner requires, except on routes with a token of their own. Defaults to MOYAI_RUNNER_LOCAL_KEY. */
  localKey?: string
  /** Test seam: replaces fs.rm for restore workspace cleanup. */
  removeWorkspaceEntry?: typeof rm
  preparationTimeoutMs?: number
  /** @internal For testing only — overrides the internal computer with a stub. */
  _computer?: ComputerHandle
}

const SECRET_ENV_KEY_RE = /(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|AUTH|DATABASE_URL|DB_URL)/i

function isEnvironmentSecret(key: string, value: string | undefined): value is string {
  return SECRET_ENV_KEY_RE.test(key) && typeof value === "string"
    && value.length >= 4 && !/^(true|false)$/i.test(value)
}

const WORKSPACE_PREPARATION_CLOCK_SKEW_MS = 5_000

// Also catches a password copied out of a larger secret, such as a database URL or JSON credentials.
// Short values are skipped because they turn up inside unrelated secrets by chance.
function matchesSecret(value: string, secrets: readonly string[]) {
  const quoted = JSON.stringify(value).slice(1, -1)
  return secrets.some(secret => {
    if (!secret) return false
    if (value.includes(secret)) return true
    const decoded = secret.replace(/(?:%[0-9a-f]{2})+/gi, part => {
      try { return decodeURIComponent(part) } catch { return part }
    })
    return value.length >= 8 && [secret, decoded].some(text => text.includes(value) || text.includes(quoted))
  })
}

function collectTurnSecrets(req: {
  nativeStateKey?: string
  gatewayApiKey?: string
  gatewayMcpToken?: string
  gatewayImageToken?: string
  gatewayScriptToken?: string
  skills?: { token: string; management?: string }
  computerKey?: string
  steeringKey?: string
  slackToken?: string
  delegation?: { token?: string }
  uploadToken?: string
  publication?: { token: string; previewKey?: string }
  knowledge?: { token?: string }
  sessionLookup?: { token?: string }
  onePasswordGrant?: string
  orchestration?: { token?: string }
  acpPeerToken?: string
  env?: Record<string, string>
  personalSecrets?: Record<string, string>
  gitHubRefresh?: { capability: string }
  workloadIdentity?: { capability: string }
}): string[] {
  const secrets: string[] = []
  if (req.nativeStateKey) secrets.push(req.nativeStateKey)
  secrets.push(...Object.values(req.personalSecrets ?? {}))
  if (req.env?.MOYAI_GIT_READ_RELAY) {
    const grant = JSON.parse(req.env.MOYAI_GIT_READ_RELAY) as { token?: string }
    if (grant.token) secrets.push(grant.token)
  }
  if (req.gatewayApiKey) secrets.push(req.gatewayApiKey)
  if (req.gitHubRefresh) secrets.push(req.gitHubRefresh.capability)
  if (req.workloadIdentity) secrets.push(req.workloadIdentity.capability)
  if (req.gatewayMcpToken) secrets.push(req.gatewayMcpToken)
  if (req.gatewayImageToken) secrets.push(req.gatewayImageToken)
  if (req.gatewayScriptToken) secrets.push(req.gatewayScriptToken)
  if (req.skills) secrets.push(req.skills.token)
  if (req.skills?.management) secrets.push(req.skills.management)
  if (req.computerKey) secrets.push(req.computerKey)
  if (req.steeringKey) secrets.push(req.steeringKey)
  if (req.slackToken) secrets.push(req.slackToken)
  if (req.delegation?.token) secrets.push(req.delegation.token)
  if (req.uploadToken) secrets.push(req.uploadToken)
  if (req.publication) {
    secrets.push(req.publication.token)
    if (req.publication.previewKey) secrets.push(req.publication.previewKey)
  }
  if (req.knowledge?.token) secrets.push(req.knowledge.token)
  if (req.sessionLookup?.token) secrets.push(req.sessionLookup.token)
  if (req.onePasswordGrant) secrets.push(req.onePasswordGrant)
  if (req.orchestration?.token) secrets.push(req.orchestration.token)
  if (req.acpPeerToken) secrets.push(req.acpPeerToken)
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

const localMcpRoutes = new Set(["/background-wait/mcp", "/computer/mcp", "/images/mcp", "/onepassword/mcp", "/skills/mcp", "/slack-files/mcp", publicationsPath])

const noCheckpoints = "This session works on files that stay on the computer, so there is no checkpoint."

export function createRunnerApp(options: RunnerOptions = {}): FastifyInstance {
  const configuredWorkspace = options.workspaceDir ?? process.env.MOYAI_WORKSPACE_DIR
  const configuredProject = options.projectDir ?? process.env.MOYAI_PROJECT_DIR
  const projectDir = configuredProject ? resolveProject(configuredProject, configuredWorkspace) : undefined
  // A person's computer is not a sandbox: other programs on it can reach this port.
  if (projectDir && !options.accessKey) throw new Error("A runner on a person's computer needs an access key.")
  const workspaceDir = configuredWorkspace ?? "/workspace"
  const startedIn = projectDir && realpathSync(workspaceDir)
  /** What the Files and Git panels show. */
  const filesRoot = projectDir ?? resolve(workspaceDir)
  const localCheckouts = projectDir ? { catalogRoot: resolve(workspaceDir) } : undefined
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
    earlyParentRoutes: ["POST /turns"],
    resolveBodyTraceContext: (request) => {
      const body = request.body as { attribution?: { traceparent?: string; tracestate?: string } } | null | undefined
      const attribution = body?.attribution
      if (!attribution?.traceparent) return undefined
      return { traceparent: attribution.traceparent, tracestate: attribution.tracestate }
    },
  })
  void app.register(fastifyRateLimit, { max: 300, timeWindow: "1 minute" })
  void app.register(websocket, { options: { maxPayload: 1024 * 1024 } })
  const activity = new ActivityTracker()
  const bootId = randomUUID()
  const sandboxId = process.env.OPENSANDBOX_ID
  const requireSandboxId = process.env.MOYAI_RUNNER_REQUIRE_SANDBOX_ID === "true"
  if (requireSandboxId && !sandboxId) throw new Error("OpenSandbox did not supply a runner sandbox ID")
  const localRunner = options.local ?? process.env.MOYAI_RUNNER_LOCAL === "true"
  const localKey = options.localKey ?? process.env.MOYAI_RUNNER_LOCAL_KEY
  // Agents inherit this environment.
  delete process.env.MOYAI_RUNNER_LOCAL_KEY
  // No network boundary surrounds a local runner, so another user of the computer or a web page
  // could otherwise reach it directly, or by pointing its own hostname at loopback.
  if (localRunner) app.addHook("onRequest", async (request, reply) => {
    const loopback = (value?: string) => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(value ?? "")
    const { host, origin } = request.headers
    if (!loopback(host) || (origin !== undefined && !loopback(origin.replace(/^https?:\/\//, "")))) {
      return reply.status(403).send({ error: "Forbidden" })
    }
    if (request.routeOptions.config.ownToken) return
    const supplied = Buffer.from(String(request.headers["x-moyai-local-key"] ?? ""))
    const expected = Buffer.from(localKey ?? "")
    if (localKey !== undefined && (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))) {
      return reply.status(401).send({ error: "Unauthorized" })
    }
  })
  app.addHook("onRequest", async (request, reply) => {
    const route = request.routeOptions.url
    const target = request.headers[RUNNER_SANDBOX_ID_HEADER]
    if (!sandboxId || route === "/health" || target === sandboxId) return
    if (target === undefined && !requireSandboxId) return
    const peer = request.raw.socket.remoteAddress?.replace(/^::ffff:/, "")
    if (target === undefined && (peer === "::1" || peer === "127.0.0.1") && route && localMcpRoutes.has(route)) return
    if (route === "/git/push" || route === "/git/rebase") {
      recordGitFailure(route === "/git/push" ? "push" : "rebase", "sandbox_mismatch", "WorkspaceConflict")
      return reply.status(409).send({ error: "Request is addressed to another sandbox", code: "STALE_WRITER",
        reason: "sandbox_mismatch" satisfies RunnerGitPushConflictReason })
    }
    throw new StaleWriterError("Request is addressed to another sandbox")
  })
  if (options.accessKey) {
    const accessKey = options.accessKey
    app.addHook("onRequest", async (request, reply) => {
      const route = request.routeOptions.url
      if (route && localMcpRoutes.has(route)) return
      if (!validAccessKey(accessKey, request.headers[RUNNER_ACCESS_KEY_HEADER])) return reply.code(401).send({ error: "Unauthorized" })
    })
  }
  const bridge = new AcpBridge({ projectDir })
  let memoryMonitor: ReturnType<typeof startMemoryMonitor> | undefined
  let oomGuard: ReturnType<typeof startOomGuard> | undefined
  app.addHook("onReady", async () => {
    if (agentIsolation) process.umask(0o002)
    await resetAgent()
    if (agentIsolation) await resetBrowser()
    // These watch a sandbox's own memory limit. A computer's operating system already does this job.
    if (projectDir) return
    memoryMonitor = startMemoryMonitor({
      logger: {
        warn: (fields, msg) => console.warn(JSON.stringify({ level: "warn", msg, ...fields })),
      },
    })
    const runnerUid = process.getuid?.()
    oomGuard = startOomGuard({
      // Under isolation every agent process runs as its own UID; leave the runner's helpers and the desktop browser alone.
      protectUids: agentIsolation && runnerUid !== undefined ? [runnerUid, browserUid] : [],
      harnessPids: () => bridge.harnessPids(),
      protectedPids: () => computer?.helperPids() ?? [],
      kill: ({ pgid, uid }) => {
        if (uid === runnerUid) {
          process.kill(-pgid, "SIGKILL")
          return true
        }
        return agentIsolation && signalIsolatedHarness(pgid, "SIGKILL")
      },
      logger: {
        warn: (fields, msg) => console.warn(JSON.stringify({ level: "warn", msg, ...fields })),
      },
    })
  })
  // Harness processes inherit the runner environment, so installing here puts
  // the moyai-oidc CLI on PATH for every shell in the sandbox.
  const workloadIdentity = new WorkloadIdentityLease()
  workloadIdentity.install(process.env)
  const skills = registerSkills(app)
  const images = registerImages(app, workspaceDir, undefined, projectDir)
  const onePassword = registerOnePassword(app)
  const waits = registerBackgroundWait(app, workspaceDir)
  const computer = options._computer !== undefined
    ? options._computer
    : projectDir ? process.env.MOYAI_LOCAL_COMPUTER ? registerLocalComputer(app, process.env.MOYAI_LOCAL_COMPUTER, { project: projectDir, output: join(resolve(workspaceDir), "chrome") }) : undefined
    : (options.computer ?? process.env.MOYAI_COMPUTER_ENABLED === "true") ? registerComputer(app, workspaceDir) : undefined
  const publications = registerPublications(app, workspaceDir, computer?.readCapture, projectDir)
  const attachments = registerSlackFiles(app, workspaceDir, computer?.readCapture, publications.shareMedia, projectDir)
  let turn: TurnStream | undefined
  let previousPrincipal: string | null | undefined
  let nativeStateKey: string | undefined
  // Once a field has been read, only resume an ID issued by a subsequent
  // turn on this binding. Null blocks all resumes until we see a fresh ID.
  let allowedNativeSessionId: string | null | undefined
  let nativeResetPending = false
  async function discardNativeState() {
    nativeResetPending = true
    await bridge.clear()
    await resetAgent()
    nativeResetPending = false
  }
  let steering: TurnSteering | undefined
  registerSteering(app, () => steering)
  const acpPeer = registerAcpServer(app, {
    activity,
    currentTurn: () => turn,
    currentSteering: () => steering,
  })
  let turnAdmissionScope = randomUUID()
  const assertTurnAdmissionScope = (scope: unknown, required = false) => {
    if ((required || scope !== undefined) && scope !== turnAdmissionScope) {
      throw new StaleWriterError("Runner turn admission scope changed", RUNNER_ADMISSION_SCOPE_MISMATCH)
    }
  }
  let restorePending = false
  const admissions = new Map<string, "started" | "interrupted">()
  const decisions = new Map<string, string>()
  const sandboxShutdown = new Error("Sandbox runner is shutting down")
  type AttachBinding = { runId: string; sessionId: string; writerEpoch: number }
  let preparedMcp: { binding: AttachBinding; slackToken?: string; files?: ReturnType<typeof attachments.begin>;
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
    memoryMonitor?.stop()
    oomGuard?.stop()
    if (turn) activity.interruptRun(turn.runId, sandboxShutdown)
    if (preparedMcp) await dropPreparedMcp(preparedMcp)
    await bridge.close()
    workloadIdentity.close()
  })

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof CheckpointArchiveDeadlineExceeded) {
      return reply.status(500).send({ error: err.message, code: CHECKPOINT_ARCHIVE_DEADLINE_EXCEEDED })
    }
    if (err instanceof StaleWriterError) {
      return reply.status(409).send({ error: err.message, code: "STALE_WRITER", reason: err.reason })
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
  const hasRestoreMarker = () => {
    const marker = lstatSync(restoreMarker, { throwIfNoEntry: false })
    return !!marker?.isFile() && (!agentIsolation || marker.uid === process.getuid?.())
  }
  const isRestorePending = () => restorePending || hasRestoreMarker()
  const markRestorePending = async () => {
    restorePending = true
    if (!hasRestoreMarker()) await writeFile(restoreMarker, "1", { flag: "wx", mode: 0o600 })
  }

  const activityState = () => {
    const state = activity.getActivity()
    return {
      ...state,
      bootId,
      ...(sandboxId && { sandboxId }),
      turnAdmissionScope,
      ...(publicKey && { supportsWorkspacePreparation: true, supportsConditionScripts: true }),
      ...(isRestorePending() ? { needsRestore: true } : {}),
      ...(process.env.MOYAI_ACP_PREWARM === "true" && { supportsPreparedMcpAttach: true }),
      // A viewer keeps this sandbox alive without blocking the next chat turn.
      ...(computer?.busy && state.canRelease ? { canRelease: false, canStartTurn: true, reason: "The desktop is in use" } : {}),
      // A checkpoint or restore is mutating the bound workspace: report it so the
      // server gates admission up front instead of discovering an ambiguous 409 on
      // submit. Only while bound — the warm pool kills unbound sandboxes (e.g. mid
      // prewarm) that report themselves not admission-ready.
      ...(resetting && state.sessionId !== null
        ? { resetting: true, canStartTurn: false, reason: "The workspace is busy with a checkpoint or restore" }
        : {}),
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
      // Prefer reusable harnesses so prewarm() returns as soon as one is ready while
      // Hermes continues preparing in the background (matches #1152 early-return path).
      const prewarmed = await bridge.prewarm(workspaceDir, false, AbortSignal.timeout(18_000), ["claude-code", "codex"])
      return { prewarmed }
    } finally {
      resetting = false
    }
  })

  app.post("/acp/prepared-mcp-attach", async (request, reply) => {
    const state = activity.getActivity()
    if (resetting || preparedMcp || !state.canRelease || isRestorePending() || previousPrincipal !== undefined) {
      return { attached: false, servers: [] }
    }
    const body = request.body as {
      runId?: unknown; sessionId?: unknown; writerEpoch?: unknown
      gatewayBaseUrl?: unknown; gatewayMcpToken?: unknown; adminMcp?: unknown; slackToken?: unknown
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
    const slackToken = typeof body.slackToken === "string" && body.slackToken ? body.slackToken : undefined
    const gatewayMcpToken = typeof body.gatewayMcpToken === "string" && body.gatewayMcpToken ? body.gatewayMcpToken : undefined
    if (body.slackToken !== undefined && !slackToken) {
      return reply.status(400).send({ error: "Invalid Slack grant" })
    }
    if (!slackToken && !gatewayMcpToken) {
      return reply.status(400).send({ error: "Invalid MCP attach grants" })
    }
    const slack = slackToken ? slackServer(slackToken) : undefined
    if (slackToken && !slack) return { attached: false, servers: [] }
    const binding = { runId: body.runId, sessionId: body.sessionId, writerEpoch: body.writerEpoch }
    const cancel = new AbortController()
    const files = slack ? attachments.begin(slack, cancel.signal) : undefined
    const pending = {
      binding, slackToken, files, cancel,
      attached: bridge.earlyAttachPreparedMcp({
        ...binding,
        gatewayBaseUrl: body.gatewayBaseUrl,
        gatewayMcpToken, adminMcp: body.adminMcp === true,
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
    assertTurnAdmissionScope(body.admissionScope, true)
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
  let workspaceGeneration = 0
  const ownsGitWorkspace = (sessionId: string, writerEpoch: number) => {
    const state = activity.getActivity()
    return !resetting && !isRestorePending() && state.sessionId === sessionId && state.writerEpoch === writerEpoch
  }
  const preview = registerRunnerPreview(app, ownsGitWorkspace)

  app.get("/git", async (request, reply) => {
    const query = request.query as { sessionId?: string; writerEpoch?: string; path?: unknown }
    const parsed = SessionGitBinding.safeParse({ ...query, writerEpoch: Number(query.writerEpoch) })
    if (!parsed.success) return reply.status(400).send({ error: "Invalid workspace binding." })
    if (query.path !== undefined && typeof query.path !== "string") return reply.status(400).send({ error: "Invalid checkout path." })
    const { sessionId, writerEpoch } = parsed.data
    if (!ownsGitWorkspace(sessionId, writerEpoch)) throw new StaleWriterError("The workspace changed. Try again.")
    const status = await workspaceRepositories(filesRoot, query.path, localCheckouts)
    if (!ownsGitWorkspace(sessionId, writerEpoch)) throw new StaleWriterError("The workspace changed. Try again.")
    if (query.path !== undefined && status.truncated) {
      return reply.status(503).send({ error: "Couldn't read the checkout's Git status; try again." })
    }
    return status
  })

  app.get("/git/patch", async (request, reply) => {
    const query = request.query as { sessionId?: string; writerEpoch?: string; path?: unknown; file?: unknown; from?: unknown }
    const parsed = SessionGitBinding.safeParse({ ...query, writerEpoch: Number(query.writerEpoch) })
    if (!parsed.success) return reply.status(400).send({ error: "Invalid workspace binding." })
    if (typeof query.path !== "string" || typeof query.file !== "string" ||
        (query.from !== undefined && typeof query.from !== "string")) {
      return reply.status(400).send({ error: "Invalid file selection." })
    }
    const { sessionId, writerEpoch } = parsed.data
    const generation = workspaceGeneration
    const assertCurrentWorkspace = () => {
      if (generation !== workspaceGeneration || !ownsGitWorkspace(sessionId, writerEpoch)) {
        throw new StaleWriterError("The workspace changed. Try again.")
      }
    }
    assertCurrentWorkspace()
    let patch: Buffer
    try {
      patch = await workspaceFilePatch(filesRoot, query.path, query.file, query.from, localCheckouts)
    } catch (error) {
      assertCurrentWorkspace()
      if (error instanceof GitPatchError) return reply.status(error.statusCode).send({ error: error.message })
      throw error
    }
    assertCurrentWorkspace()
    return { patch: patch.toString("base64") }
  })

  /**
   * Fences a workspace read like /git/patch: the binding must hold and the workspace
   * generation must not change (a restore can finish within the same session and epoch).
   */
  async function fencedWorkspaceRead<T>(sessionId: string, writerEpoch: number, read: () => Promise<T>): Promise<T> {
    const generation = workspaceGeneration
    const assertCurrentWorkspace = () => {
      if (generation !== workspaceGeneration || !ownsGitWorkspace(sessionId, writerEpoch)) {
        throw new StaleWriterError("The workspace changed. Try again.")
      }
    }
    assertCurrentWorkspace()
    let result: T
    try {
      result = await read()
    } catch (error) {
      assertCurrentWorkspace()
      throw error
    }
    assertCurrentWorkspace()
    return result
  }

  app.post("/git/handoff", async (request, reply) => {
    const parsed = RunnerLocalHandoff.safeParse(request.body)
    if (!parsed.success) return reply.status(400).send({ error: "Invalid local handoff request." })
    const { sessionId, writerEpoch } = parsed.data
    try {
      const patch = await fencedWorkspaceRead(sessionId, writerEpoch, () => exportLocalHandoff(filesRoot, parsed.data, localCheckouts))
      return { patch: patch.toString("base64") }
    } catch (error) {
      if (error instanceof GitPatchError) return reply.status(error.statusCode).send({ error: error.message })
      throw error
    }
  })

  app.get("/git/changes", async (request, reply) => {
    const query = request.query as { sessionId?: string; writerEpoch?: string; path?: unknown }
    const parsed = SessionGitBinding.safeParse({ ...query, writerEpoch: Number(query.writerEpoch) })
    if (!parsed.success) return reply.status(400).send({ error: "Invalid workspace binding." })
    if (typeof query.path !== "string") return reply.status(400).send({ error: "Invalid checkout path." })
    const path = query.path
    const { sessionId, writerEpoch } = parsed.data
    const changes = await fencedWorkspaceRead(sessionId, writerEpoch, () => checkoutChanges(filesRoot, path, localCheckouts))
    if (!changes) return reply.status(409).send({ error: "The checkout changed. Refresh the Git status and try again." })
    return changes
  })

  app.get("/workspace/list", async (request, reply) => {
    const query = request.query as { sessionId?: string; writerEpoch?: string; dir?: unknown }
    const parsed = SessionGitBinding.safeParse({ ...query, writerEpoch: Number(query.writerEpoch) })
    if (!parsed.success) return reply.status(400).send({ error: "Invalid workspace binding." })
    if (query.dir !== undefined && typeof query.dir !== "string") return reply.status(400).send({ error: "Invalid folder path." })
    const dir = query.dir ?? "."
    const { sessionId, writerEpoch } = parsed.data
    try {
      return await fencedWorkspaceRead(sessionId, writerEpoch, () => listWorkspaceDirectory(filesRoot, dir))
    } catch (error) {
      if (error instanceof WorkspaceReadError) return reply.status(error.statusCode).send({ error: error.message })
      throw error
    }
  })

  app.get("/workspace/file", async (request, reply) => {
    const query = request.query as { sessionId?: string; writerEpoch?: string; file?: unknown; full?: unknown }
    const parsed = SessionGitBinding.safeParse({ ...query, writerEpoch: Number(query.writerEpoch) })
    if (!parsed.success) return reply.status(400).send({ error: "Invalid workspace binding." })
    if (typeof query.file !== "string") return reply.status(400).send({ error: "Invalid file path." })
    const file = query.file
    // A parent sharing a file with a child needs the whole file, not a preview.
    const maxBytes = query.full === "1" ? SESSION_WORKSPACE_LIMITS.sharedFileBytes : SESSION_WORKSPACE_LIMITS.fileBytes
    const { sessionId, writerEpoch } = parsed.data
    try {
      return await fencedWorkspaceRead(sessionId, writerEpoch, () => readWorkspaceFile(filesRoot, file, maxBytes))
    } catch (error) {
      if (error instanceof WorkspaceReadError) return reply.status(error.statusCode).send({ error: error.message })
      throw error
    }
  })

  app.route({
    method: ["GET", "HEAD"], url: "/workspace/media",
    async handler(request, reply) {
      const query = request.query as { sessionId?: string; writerEpoch?: string; file?: unknown }
      const parsed = SessionGitBinding.safeParse({ ...query, writerEpoch: Number(query.writerEpoch) })
      if (!parsed.success) return reply.status(400).send({ error: "Invalid workspace binding." })
      if (typeof query.file !== "string") return reply.status(400).send({ error: "Invalid file path." })
      const file = query.file
      const { sessionId, writerEpoch } = parsed.data
      let opened: Awaited<ReturnType<typeof openWorkspaceMedia>> | undefined
      try {
        await fencedWorkspaceRead(sessionId, writerEpoch, async () => { opened = await openWorkspaceMedia(filesRoot, file) })
      } catch (error) {
        await opened?.handle.close()
        if (error instanceof WorkspaceReadError) return reply.status(error.statusCode).send({ error: error.message })
        throw error
      }
      return sendFile(request, reply, opened!)
    },
  })

  const recordGitFailure = (stage: "push" | "rebase", reason: string, errorClass: string, mismatch?: string) => {
    const span = trace.getActiveSpan()
    span?.setAttributes({
      "moyai.pull_request.stage": stage,
      "moyai.pull_request.failure_reason": reason,
      "moyai.pull_request.error_class": errorClass,
    })
    if (mismatch) span?.setAttribute("moyai.pull_request.checkout_mismatch", mismatch)
  }

  app.post("/git/push", async (request, reply) => {
    const parsed = RunnerGitPush.safeParse(request.body)
    if (!parsed.success) {
      recordGitFailure("push", "invalid_arguments", "ValidationError")
      return reply.status(400).send({ error: "Invalid branch push request." })
    }
    const conflict = (reason: RunnerGitPushConflictReason, error: string) => {
      recordGitFailure("push", reason, "WorkspaceConflict")
      return reply.status(409).send({ error, code: "STALE_WRITER", reason })
    }
    if (pushing) return conflict("push_in_progress", "A branch push is already in progress.")
    const { sessionId, writerEpoch, runId } = parsed.data
    if (!ownsGitWorkspace(sessionId, writerEpoch)) return conflict("stale_writer", "The workspace changed. Try again.")
    if (runId !== undefined && !activity.isRunActive(runId)) {
      return conflict("run_inactive", "This run is no longer active.")
    }
    if (runId === undefined ? computer?.busy : computer?.hasHumanControl) {
      return conflict("desktop_in_use", "A person is using the desktop. Wait for them to finish and try again.")
    }
    pushing = true
    const operation = "git-push"
    activity.startRun(operation)
    try {
      await pushWorkspaceBranch(filesRoot, parsed.data, localCheckouts)
      return { ok: true }
    } catch (error) {
      if (error instanceof GitPushError) {
        recordGitFailure("push", error.reason ?? "invalid_relay", "GitPushError", error.checkoutMismatch)
        const mismatch = error.checkoutMismatch
        const checkoutMismatch: RunnerGitCheckoutMismatch | undefined = mismatch && mismatch !== "unresolved"
          ? mismatch === "repository" ? "checkout_origin" : `checkout_${mismatch}`
          : undefined
        return reply.status(error.statusCode).send({
          error: error.message, reason: error.statusCode === 409 || error.statusCode === 413 ? error.reason : undefined, checkoutMismatch,
        })
      }
      trace.getActiveSpan()?.setAttribute("moyai.git.push.error_class", "runner_internal")
      recordGitFailure("push", "unexpected_error", "Error")
      return reply.status(502).send({ error: "The workspace branch could not be pushed." })
    } finally {
      pushing = false
      activity.finishRun(operation)
    }
  })

  app.post("/git/rebase", async (request, reply) => {
    const parsed = RunnerGitRebase.safeParse(request.body)
    if (!parsed.success) {
      recordGitFailure("rebase", "invalid_arguments", "ValidationError")
      return reply.status(400).send({ error: "Invalid branch rebase request." })
    }
    const conflict = (reason: RunnerGitPushConflictReason, error: string) => {
      recordGitFailure("rebase", reason, "WorkspaceConflict")
      return reply.status(409).send({ error, code: "STALE_WRITER", reason })
    }
    if (pushing) return conflict("push_in_progress", "A branch push is already in progress.")
    const { sessionId, writerEpoch, runId } = parsed.data
    if (!ownsGitWorkspace(sessionId, writerEpoch)) return conflict("stale_writer", "The workspace changed. Try again.")
    if (runId !== undefined && !activity.isRunActive(runId)) {
      return conflict("run_inactive", "This run is no longer active.")
    }
    if (runId === undefined ? computer?.busy : computer?.hasHumanControl) {
      return conflict("desktop_in_use", "A person is using the desktop. Wait for them to finish and try again.")
    }
    pushing = true
    const operation = "git-rebase"
    activity.startRun(operation)
    try {
      const commit = await rebaseWorkspaceBranch(filesRoot, parsed.data, localCheckouts)
      return { ok: true, commit }
    } catch (error) {
      if (error instanceof GitPushError) {
        recordGitFailure("rebase", error.reason ?? "invalid_relay", "GitPushError", error.checkoutMismatch)
        return reply.status(error.statusCode).send({ error: error.message, reason: error.statusCode === 409 ? error.reason : undefined })
      }
      recordGitFailure("rebase", "unexpected_error", "Error")
      return reply.status(502).send({ error: "The workspace branch could not be rebased." })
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
    workspaceGeneration++
    resetting = true
    try {
      if (preparedMcp) await dropPreparedMcp(preparedMcp)
      await resetAgent()
      await bridge.clear()
      await computer?.reset()
      turn = undefined
      steering = undefined
      acpPeer.clear()
      restorePending = false
      await rm(restoreMarker, { force: true })
      admissions.clear()
      decisions.clear()
      // The agent could have swapped the workspace for a link to the project since the last check.
      if (projectDir) resolveProject(projectDir, workspaceDir, startedIn)
      await mkdir(workspaceDir, { recursive: true })
      const entries = await readdir(workspaceDir)
      await Promise.all(
        entries.filter(entry => !projectDir || entry !== WORKSPACE_MARKER).map((entry) => rm(join(workspaceDir, entry), { recursive: true, force: true })),
      )
      previousPrincipal = undefined
      nativeStateKey = undefined
      allowedNativeSessionId = undefined
      nativeResetPending = false
      if (bind) activity.bind(bind, 0)
      allowedOrigins = nextOrigins
      return reply.send({ ok: true })
    } finally {
      resetting = false
    }
  })

  app.post("/restore", async (request, reply) => {
    if (projectDir) return reply.code(409).send({ error: noCheckpoints })
    if (pushing) throw new StaleWriterError("A branch push is in progress.")
    const parsed = RunnerRestoreRequestSchema.parse(request.body)
    if (resetting || !activity.getActivity().canRelease) throw new StaleWriterError("Workspace busy")
    activity.assertEpoch(parsed.sessionId, parsed.writerEpoch)
    workspaceGeneration++
    resetting = true
    try {
      if (preparedMcp) await dropPreparedMcp(preparedMcp)
      await resetAgent()
      await bridge.clear()
      previousPrincipal = undefined
      nativeStateKey = undefined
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
    if (projectDir) return reply.code(409).send({ error: noCheckpoints })
    const receivedAt = performance.now()
    const scope = request.headers[RUNNER_TURN_SCOPE_HEADER]
    assertTurnAdmissionScope(scope)
    if (pushing) throw new StaleWriterError("The workspace is busy.")
    const parsed = RunnerCheckpointRequestSchema.parse(request.body)
    const archiveDeadline = parsed.archiveBudgetMs === undefined ? undefined : receivedAt + parsed.archiveBudgetMs
    if (resetting || !activity.getActivity().canRelease) throw new StaleWriterError("Workspace busy")
    if (computer?.busy) throw new StaleWriterError("The desktop is in use")
    if (isRestorePending()) {
      throw new StaleWriterError("Workspace restore did not complete")
    }
    activity.assertEpoch(parsed.sessionId, parsed.writerEpoch)
    const controller = new AbortController()
    const abortCheckpoint = () => {
      if (!reply.raw.writableFinished) controller.abort(new Error("Checkpoint client disconnected"))
    }
    // The request body has already been read; observe the lifetime of the response.
    reply.raw.once("close", abortCheckpoint)
    if (reply.raw.destroyed) abortCheckpoint()
    resetting = true
    try {
      if (preparedMcp) await dropPreparedMcp(preparedMcp)
      await bridge.clear()
      await resetAgent({ preserveHome: true })
      const bytes = await withRunnerSpan(
        "moyai.runner.checkpoint",
        { "moyai.session_id": parsed.sessionId, "moyai.writer_epoch": parsed.writerEpoch },
        async (span) => {
          return createWorkspaceBundle(workspaceDir, parsed.nativeStatePaths, async bundle => {
            span.setAttribute("moyai.checkpoint.bytes", bundle.bytes)
            const startedAt = performance.now()
            try {
              await withRunnerSpan(
                "moyai.runner.bundle_upload",
                { "moyai.session_id": parsed.sessionId, "moyai.checkpoint.bytes": bundle.bytes },
                () => uploadBundle(parsed.uploadUrl, bundle, allowedOrigins, controller.signal),
              )
            } finally {
              span.setAttribute("moyai.checkpoint.upload.duration_ms", performance.now() - startedAt)
            }
            return bundle.bytes
          }, archiveDeadline, nativeStateKey, controller.signal, span)
        },
      )
      return reply.send({ ok: true, bytes })
    } finally {
      reply.raw.off("close", abortCheckpoint)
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
    const retired = turn?.runId === runId && turn.nativeSessionId() === null
    return reply.send({ ok: interrupted, ...(retired && { nativeSessionId: null }) })
  })

  app.post("/approvals/:approvalId/decide", async (request, reply) => {
    const { approvalId } = request.params as { approvalId: string }
    const body = RunnerApprovalDecisionSchema.parse({
      ...(request.body as Record<string, unknown>),
      approvalId,
    })
    if (!bridge.mayDecide(approvalId, request.headers["x-moyai-computer"])) return reply.status(403).send({ ok: false })
    // A replay must match the whole decision, including Always allow, to be acknowledged.
    const decision = `${body.approved}:${body.approved && body.always === true}`
    if (decisions.has(approvalId)) {
      const same = decisions.get(approvalId) === decision
      return reply.status(same ? 200 : 409).send({ ok: same })
    }
    const resolved = bridge.resolveApproval(body.approvalId, body.approved, body.reason, body.always)
    if (resolved) decisions.set(approvalId, decision)
    return reply.status(resolved ? 200 : 404).send({ ok: resolved })
  })

  app.post("/turns/:runId/approvals/:approvalId/acknowledge-expiry", async (request, reply) => {
    const { runId, approvalId } = request.params as { runId: string; approvalId: string }
    if (turn?.runId !== runId || !turn.acknowledgeApprovalExpiry(approvalId)) return reply.code(404).send()
    return reply.code(204).send()
  })

  app.get("/turns/:runId/events", async (request, reply) => {
    const { runId } = request.params as { runId: string }
    const { sessionId, epoch, after } = request.query as Record<string, string>
    const scope = request.headers[RUNNER_TURN_SCOPE_HEADER]
    assertTurnAdmissionScope(scope)
    if (!turn || turn.runId !== runId || turn.sessionId !== sessionId || turn.epoch !== Number(epoch)) {
      // While a checkpoint or restore holds the workspace, "no matching turn" is not
      // authoritative evidence that the turn was never admitted elsewhere in time: a
      // scoped caller gets a retryable busy conflict instead of an ambiguous 404 that
      // would send its recovery into the zero-cursor resubmission path mid-mutation.
      if (resetting && scope !== undefined) {
        return reply.status(409).send({
          error: "The workspace is busy with a checkpoint or restore. Retry once it completes.",
          code: RUNNER_BUSY_CODE, reason: "resetting",
        })
      }
      return reply.status(404).send({ error: "Turn unavailable" })
    }
    turn.attach(reply.raw, Number(after))
    reply.hijack()
  })

  app.post("/turns", async (request, reply) => {
    const runnerStartedAt = performance.now()
    const parsed = RunnerTurnRequestSchema.parse(request.body)
    if (projectDir && parsed.restoreUrl) return reply.code(409).send({ error: noCheckpoints })
    const scope = request.headers[RUNNER_TURN_SCOPE_HEADER]
    const scoped = request.headers["content-type"] === RUNNER_SCOPED_TURN_CONTENT_TYPE
    assertTurnAdmissionScope(scope, scoped)
    if (resetting) {
      // Rejected before any admission bookkeeping: nothing was claimed and nothing ran.
      // A caller that proved the current reservation gets a typed busy conflict it may
      // retry verbatim; an unscoped legacy caller keeps the opaque stale-writer 409.
      if (scope === undefined) throw new StaleWriterError("Workspace busy")
      return reply.status(409).send({
        error: "The workspace is busy with a checkpoint or restore. Retry once it completes.",
        code: RUNNER_BUSY_CODE, reason: "resetting",
      })
    }
    if (scope && turn?.runId === parsed.runId && turn.sessionId === parsed.sessionId && turn.epoch === parsed.writerEpoch) {
      const state = activity.getActivity()
      if (state.sessionId !== parsed.sessionId || state.writerEpoch !== parsed.writerEpoch) {
        throw new StaleWriterError("Workspace ownership changed")
      }
      reply.raw.setHeader(RUNNER_BOOT_ID_HEADER, bootId)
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
    const condition = parsed.condition
    if (condition) {
      const now = Date.now()
      // Automations never run on a person's computer.
      if (projectDir || !publicKey || !scoped || typeof scope !== "string" ||
          condition.expiresAt <= now || condition.expiresAt > now + WORKSPACE_PREPARATION_TTL_MS + WORKSPACE_PREPARATION_CLOCK_SKEW_MS ||
          !verify(null, automationConditionPayload(parsed, scope, condition.script, condition.expiresAt),
            publicKey, Buffer.from(condition.signature, "base64url"))) {
        return reply.code(401).send({ error: "Invalid automation condition authorization" })
      }
    }
    const admission = admissions.get(parsed.runId)
    if (admission === "interrupted") {
      return reply.header(RUNNER_TURN_INTERRUPTED_HEADER, "true").status(409).send({ error: "Turn interrupted before admission" })
    }
    if (admission || !activity.getActivity().canRelease) {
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
    // The server can miss the retirement event and retry the old ID across
    // multiple failed turns. An intervening turn alone cannot lift the fence.
    if (allowedNativeSessionId !== undefined && parsed.nativeSessionId !== allowedNativeSessionId) {
      parsed.nativeSessionId = null
    }
    const resumePreparation = parsed.restoreUrl && process.env.MOYAI_ACP_PREWARM === "true" ? new AbortController() : undefined
    admissions.set(parsed.runId, "started")
    const pending = preparedMcp
    const principalChanged = previousPrincipal !== undefined && previousPrincipal !== (parsed.initiatorUserId ?? null)
    const reuseFiles = Boolean(!principalChanged && pending && scope === turnAdmissionScope && matchesAttach(pending.binding, parsed) &&
      !pending.cancel.signal.aborted && pending.slackToken === parsed.slackToken && !parsed.restoreUrl &&
      parsed.harness.id === "claude-code" && !parsed.nativeSessionId)
    if (reuseFiles && pending) {
      clearTimeout(pending.expiry)
      controller.signal.addEventListener("abort", () => pending.cancel.abort(), { once: true })
    }
    let adoptedPreparedMcp = false
    decisions.clear()
    const stream = new TurnStream(parsed.runId, parsed.sessionId, parsed.writerEpoch)
    const slack = slackServer(parsed.slackToken)
    const readInput = parsed.uploadToken ? uploadReader(parsed.uploadToken) : slack && slackInputs(slack)
    const prepare = prepareInputs(wsRoot, controller.signal, readInput)
    const input = new TurnSteering({
      runId: parsed.runId, sessionId: parsed.sessionId, writerEpoch: parsed.writerEpoch, steeringKey: parsed.steeringKey,
    }, prepare)
    steering = input
    turn = stream
    reply.hijack()
    reply.raw.setHeader(RUNNER_BOOT_ID_HEADER, bootId)
    stream.attach(reply.raw, 0)
    const secrets = collectTurnSecrets(parsed)
    let hasPersonalSecrets = Object.keys(parsed.personalSecrets ?? {}).length > 0
    const missingUploadServer = parsed.uploadToken && !readInput
    delete parsed.uploadToken
    let terminal: RunnerStreamEvent | undefined
    let hasReply = false
    let hasVisiblePersonalMessage = false
    let reportedLongWait = false
    let toolFirst = false
    let setupStartedAt: number | undefined
    let promptStartedAt: number | undefined
    let sentDelta = false
    let activeModelRequests = 0
    let modelActiveSince: number | undefined
    let modelActiveMs = 0
    let progressTimer: NodeJS.Timeout | undefined
    const reportLongWait = (message: string) => {
      if (reportedLongWait || (hasReply && !parsed.streamMessages) || controller.signal.aborted) return
      reportedLongWait = true
      clearTimeout(progressTimer)
      stream.emit({ type: "status", code: "long_wait", message }, secrets)
    }
    const reportToolProgress = (event: Extract<RunnerStreamEvent, { type: "tool_call" }>) => {
      if (!parsed.progressDeadline || hasReply || hasVisiblePersonalMessage || toolFirst || reportedLongWait || event.name === "ToolSearch") return
      toolFirst = true
      const message = toolFirstProgressMessage(event.name, event.details?.kind)
      const send = () => {
        if (!terminal && !hasVisiblePersonalMessage && (!hasReply || parsed.streamMessages)) reportLongWait(message)
      }
      const remaining = parsed.progressDeadline - Date.now()
      if (remaining <= 0) send()
      else progressTimer = setTimeout(send, remaining).unref()
    }
    const emit = (event: RunnerStreamEvent) => {
      if (hasPersonalSecrets && (event.type === "delta" || event.type === "thought_delta")) return
      // Chat replies need every complete message. A personal-secret turn withholds
      // its deltas, so a complete message (redacted as a whole) is the only way
      // the transcript can place narration between that turn's tool calls.
      if (event.type === "message" && !parsed.streamMessages) {
        if (hasPersonalSecrets) {
          if (hasVisibleText(event.text)) hasVisiblePersonalMessage = true
          stream.emit(event, secrets)
        }
        return
      }
      if ((event.type === "delta" || event.type === "message") && hasVisibleText(event.text)) hasReply = true
      if (event.type === "tool_call" && event.name === "Compact conversation") {
        reportLongWait("I’m compacting the conversation so I can continue.")
      }
      if (event.type === "complete" || event.type === "error") {
        terminal = event
        clearTimeout(progressTimer)
      } else {
        if (event.type === "delta" && !sentDelta) {
          sentDelta = true
          if (setupStartedAt !== undefined && promptStartedAt !== undefined) {
            const now = performance.now()
            const elapsed = (at: number) => Math.round(at - runnerStartedAt)
            const promptMs = elapsed(now) - elapsed(promptStartedAt)
            event = { ...event, ttfr: {
              preparationMs: elapsed(setupStartedAt),
              setupMs: elapsed(promptStartedAt) - elapsed(setupStartedAt),
              promptMs,
              modelMs: modelActiveSince === undefined ? undefined
                : Math.min(promptMs, Math.round(modelActiveMs + (activeModelRequests ? now - modelActiveSince : 0))),
            } }
          }
        }
        stream.emit(event, secrets)
        if (event.type === "tool_call") reportToolProgress(event)
      }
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
          if (nativeResetPending) await discardNativeState()
          if (agentIsolation && previousPrincipal === undefined && !parsed.restoreUrl) parsed.nativeSessionId = null
          if (principalChanged) {
            await resetAgent()
            await bridge.clear()
            if (pending) await dropPreparedMcp(pending)
            await computer?.reset()
            if (agentIsolation && !parsed.restoreUrl) parsed.nativeSessionId = null
          }
          previousPrincipal = parsed.initiatorUserId ?? null
          nativeStateKey = parsed.nativeStateKey
          if (pending && !reuseFiles && preparedMcp === pending) await dropPreparedMcp(pending)
          // A local session folder outlives its runner and holds files no checkpoint has,
          // so it is the workspace. Only an empty or half-restored folder is restored.
          const keepFolder = localRunner && !isRestorePending() &&
            (await readdir(workspaceDir).catch(() => [])).length > 0
          if (parsed.restoreUrl && !keepFolder) {
            if (!principalChanged) await resetAgent()
            await bridge.clear()
            let nativeRestored = false
            await withRunnerSpan(
              "moyai.runner.restore",
              { "moyai.session_id": parsed.sessionId, "moyai.run_id": parsed.runId },
              async (span) => {
                await mkdir(workspaceDir, { recursive: true })
                const existing = await readdir(workspaceDir)
                if (existing.length === 0) {
                  await markRestorePending()
                }
                const restore = async (extract?: () => Promise<void>) => {
                  controller.signal.throwIfAborted()
                  workspaceGeneration++
                  if (!restorePending) {
                    await markRestorePending()
                  }
                  await clearWorkspace(workspaceDir, options.removeWorkspaceEntry)
                  await extract?.()
                  await rm(restoreMarker, { force: true })
                  restorePending = false
                }
                try {
                  await streamBundle(parsed.restoreUrl!, allowedOrigins, async (body, timing) => {
                    await restore(async () => {
                      const key = agentIsolation && parsed.nativeSessionId ? nativeStateKey : undefined
                      const result = await extractWorkspaceStream(workspaceDir, body, key, controller.signal, timing)
                      span.setAttribute("moyai.checkpoint.bytes", result.bytes)
                      span.setAttribute("moyai.checkpoint.codec", result.codec)
                      span.setAttribute("moyai.restore.extract_ms", result.extractMs)
                      span.setAttribute("moyai.restore.native_ms", result.nativeMs)
                      span.setAttribute("moyai.restore.response_headers_ms", result.responseHeadersMs)
                      span.setAttribute("moyai.restore.first_byte_ms", result.firstByteMs)
                      span.setAttribute("moyai.restore.stream_read_wait_ms", result.streamReadWaitMs)
                      span.setAttribute("moyai.restore.tar_write_wait_ms", result.tarWriteWaitMs)
                      span.setAttribute("moyai.restore.tar_finalize_ms", result.tarFinalizeMs)
                      nativeRestored = result.nativeRestored
                    })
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
            if (agentIsolation && !nativeRestored) parsed.nativeSessionId = null
          }
          if (parsed.acpPeerToken) {
            acpPeer.bind({
              sessionId: parsed.sessionId,
              writerEpoch: parsed.writerEpoch,
              token: parsed.acpPeerToken,
              harnessId: parsed.harness.id,
              nativeSessionId: parsed.nativeSessionId ?? null,
              activeRunId: parsed.runId,
            })
          }
          delete parsed.nativeStateKey
          controller.signal.throwIfAborted()
          const writeWorkspaceFiles = async (entries: [string, string][]) => {
            await withRunnerSpan(
              "moyai.runner.workspace_files",
              { "moyai.session_id": parsed.sessionId, "moyai.workspace.file_count": entries.length },
              async () => {
                if (agentIsolation) {
                  const writer = isolatedHarness(process.execPath, ["-e", `
                    const fs = require("node:fs")
                    const path = require("node:path")
                    for (const [file, content] of JSON.parse(fs.readFileSync(0, "utf8"))) {
                      fs.mkdirSync(path.dirname(file), { recursive: true })
                      fs.writeFileSync(file, content)
                    }
                  `])
                  await new Promise<void>((resolve, reject) => {
                    const child = execFile(writer.executable, writer.args, {
                      cwd: wsRoot, env: {}, signal: controller.signal,
                    }, error => error ? reject(new Error("Could not write workspace files")) : resolve())
                    child.stdin?.on("error", reject)
                    child.stdin?.end(JSON.stringify(entries))
                  })
                } else if (projectDir) {
                  for (const [relPath, content] of entries) await replaceWorkspaceFile(wsRoot, relPath, content)
                } else {
                  for (const [relPath, content] of entries) {
                    const fullPath = resolve(wsRoot, relPath)
                    await mkdir(dirname(fullPath), { recursive: true })
                    await writeFile(fullPath, content, "utf8")
                  }
                }
              },
            )
          }
          if (projectDir) resolveProject(projectDir, workspaceDir, startedIn)
          if (files.length > 0) await writeWorkspaceFiles(files)
          controller.signal.throwIfAborted()
          // Setup commands and admin harness settings are for sandboxes. Both would change the person's own files.
          const preparationNotice = projectDir ? undefined : await prepareWorkspace(parsed, wsRoot, controller.signal, emit, options.preparationTimeoutMs)
          const omissionsNotice = projectDir ? undefined : await checkpointOmissionsNotice(wsRoot)
          const notices = [omissionsNotice, preparationNotice].filter(Boolean)
          if (notices.length) parsed.prompt = `${notices.join("\n\n")}\n\nCurrent request:\n${parsed.prompt}`
          controller.signal.throwIfAborted()
          const conditionOutcome = await runAutomationCondition(parsed, wsRoot, controller.signal, options.preparationTimeoutMs)
          if (conditionOutcome?.notMet) {
            const detail = redactRunnerText(conditionOutcome.detail, secrets)
            emit({
              type: "complete", conditionNotMet: true,
              text: `Condition not met (${detail.split("\n", 1)[0] || "non-zero exit"}); skipped this run without starting the agent.`
                + (detail.includes("\n") ? `\n\nCondition output:\n${detail.slice(detail.indexOf("\n") + 1)}` : ""),
            })
            return
          }
          controller.signal.throwIfAborted()
          // After preparation so the settings land in the directory the
          // harness will actually start in (a lone repository checkout once
          // cloned, otherwise the workspace root). Runs even without a
          // document so a cleared one gets unapplied from this workspace.
          const settingsWrites = projectDir ? [] : await harnessSettingsWrites(
            wsRoot, await repositoryCwd(wsRoot), parsed.harness.id, parsed.harness.settingsFile, parsed.harnessSettings)
          if (settingsWrites.length > 0) await writeWorkspaceFiles(settingsWrites)
          controller.signal.throwIfAborted()
          const preparingResume = resumePreparation && !workspaceLost
            ? bridge.prepareRestoredResume(parsed, workspaceDir, Boolean((computer && parsed.computerKey) || parsed.gatewayImageToken),
              AbortSignal.any([controller.signal, resumePreparation.signal])).catch(() => {})
            : undefined
          const additionalServers: Record<string, { url: string; token: string }> = {}
          if (parsed.onePasswordGrant) {
            const local = onePassword.begin(parsed.onePasswordGrant, controller.signal, AsyncLocalStorage.bind((value: string) => {
              // A command can print the field into the adapter's private transcript
              // before stream redaction. Retire it before exposing the file path.
              allowedNativeSessionId = null
              nativeStateKey = undefined
              stream.emit({ type: "native_session", nativeSessionId: null }, secrets)
              hasPersonalSecrets = true
              secrets.push(value)
              addRedactedSecret(value)
            }))
            if (local) additionalServers.onepassword = local
            delete parsed.onePasswordGrant
          }
          const prepared = await skills.begin(parsed, controller.signal,
            message => stream.emit({ type: "status", message }, secrets))
          if (slack) {
            additionalServers.slack = slack
            let files
            if (reuseFiles && pending?.files && !pending.cancel.signal.aborted) {
              files = pending.files
              adoptedPreparedMcp = true
              if (preparedMcp === pending) preparedMcp = undefined
            }
            controller.signal.throwIfAborted()
            files ??= attachments.begin(slack, controller.signal)
            if (files) {
              attachments.setTurn({ origin: parsed.slackOrigin, sendOnly: parsed.slackScope === "wake" })
              additionalServers.slack_files = files
            }
          }
          controller.signal.throwIfAborted()
          workloadIdentity.begin(parsed.workloadIdentity, parsed.workloadIdentityDenial ?? "unavailable_for_turn")
          const imageServer = images.begin(parsed, controller.signal, emit)
          if (imageServer) additionalServers.images = imageServer
          delete parsed.gatewayImageToken
          const publicationServer = publications.begin(parsed, controller.signal, { slackFiles: Boolean(additionalServers.slack_files) })
          if (publicationServer) additionalServers.publications = publicationServer
          preview.bind(parsed.sessionId, parsed.writerEpoch, parsed.publication?.previewKey)
          delete parsed.publication
          const waitServer = waits.begin(controller.signal, () => reportLongWait("I’m waiting for the background task to finish."))
          if (waitServer) additionalServers.wait = waitServer
          const local = computer?.begin(parsed, controller.signal, {
            isSecret: password => matchesSecret(password, secrets),
            ask: (site, password, signal, timeoutMs) => bridge.askOwner({
              toolName: TEST_PASSWORD_TOOL,
              summary: `Type ${JSON.stringify(password)} into the password field on ${site}. Approve it only if this password is fake. ` +
                "The agent can then use it on this site again without asking.",
            }, {
              sessionId: parsed.sessionId, runId: parsed.runId, ownerKey: parsed.computerKey!, signal: controller.signal, emit,
              onExpiry: approvalId => stream.trackApprovalExpiry(approvalId),
            }, signal, timeoutMs),
          })
          const tokens = [local, prepared?.skillServer, ...Object.values(additionalServers)].flatMap(server => server ? [server.token] : [])
          secrets.push(...tokens)
          if (missingUploadServer) throw new Error("Set MOYAI_INTERNAL_URL or MOYAI_PUBLIC_URL on the runner to receive web attachments.")
          const inputs = parsed.inputFiles ? await prepare(prepared?.prompt ?? parsed.prompt, parsed.inputFiles) : undefined
          const turn = { ...parsed, ...prepared, ...inputs, skills: undefined, computer: local, additionalServers, steering: input,
            onApprovalExpiry: stream.trackApprovalExpiry.bind(stream),
            onPromptStart: () => { promptStartedAt ??= performance.now() },
            onModelRequest: () => {
              if (promptStartedAt === undefined || sentDelta) return
              if (!activeModelRequests++) modelActiveSince = performance.now()
              let finished = false
              return () => {
                if (finished) return
                finished = true
                if (!--activeModelRequests && modelActiveSince !== undefined) modelActiveMs += performance.now() - modelActiveSince
              }
            },
            ...(workspaceLost ? { nativeSessionId: null } : {}) }
          if (preparingResume) await preparingResume
          setupStartedAt = performance.now()
          await withRedactedSecrets(tokens, () =>
            bridge.runTurn(turn, workspaceDir, controller.signal, local ? computerEvents(emit) : emit, secret => secrets.push(secret))
              .catch(error => { throw redactRunnerError(error) }),
          )
        },
        { earlyParent: true },
      ),
    )
      .catch((err) => {
        clearTimeout(progressTimer)
        terminal = {
          type: "error",
          message: redactRunnerText(err instanceof Error ? err.message : String(err), secrets),
        }
      })
      .finally(() => images.end())
      .finally(() => publications.end())
      .finally(() => onePassword.end())
      .finally(() => workloadIdentity.end())
      .finally(() => waits.end())
      .finally(async () => {
        const nativeId = stream.nativeSessionId()
        if (nativeId === null) {
          await discardNativeState().catch(() => {
            terminal = { type: "error", message: "Could not clear the private harness session." }
          })
        } else if (allowedNativeSessionId !== undefined && nativeId !== undefined) {
          allowedNativeSessionId = nativeId
        }
        if (resumePreparation) {
          resumePreparation.abort()
          await bridge.discardRestoredResume(parsed.runId)
        }
        await input.disconnect()
        await skills.end().catch(() => {
          stream.emit({ type: "status", message: "Could not remove temporary skill files." }, secrets)
        })
        if (pending && (adoptedPreparedMcp || preparedMcp === pending)) await dropPreparedMcp(pending)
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
          acpPeer.finishRun(parsed.runId)
          activity.finishRun(parsed.runId)
        }
      })
  })

  return app
}

// Start server when run directly
const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
if (isMain) {
  const local = Boolean(process.env.MOYAI_PROJECT_DIR)
  // The sudo policy edits system files, so it only ever applies to a sandbox image.
  if (!local) enforceSudoPolicy()
  initRunnerTelemetry()
  const port = Number(process.env.PORT ?? 8788)
  const host = process.env.HOST ?? (local ? "127.0.0.1" : "0.0.0.0")
  const accessKey = process.env.MOYAI_RUNNER_ACCESS_KEY
  // Harnesses inherit this environment. The key is only for the program that started the runner.
  delete process.env.MOYAI_RUNNER_ACCESS_KEY
  const app = createRunnerApp({ accessKey })
  const stop = () => void app.close().finally(() => shutdownRunnerTelemetry()).finally(() => process.exit(0))
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, stop)
  // The app that started this runner holds its stdin open. If the app dies, do not leave an agent running unattended.
  if (local) process.stdin.once("close", stop).resume()
  app.listen({ port, host }).then(address => {
    console.log(`[moyai-runner] listening on ${address}`)
  })
}

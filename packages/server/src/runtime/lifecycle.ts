import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { context, isSpanContextValid, SpanKind } from "@opentelemetry/api"
import {
  DEFAULT_BLUEPRINTS,
  DEFAULT_HARNESSES,
  type Blueprint,
  type HarnessEntry,
  type RunnerStreamEvent,
  type Run,
  type Session,
  type SessionEvent,
  type SessionEventKind,
} from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { currentTracestate, injectTraceHeaders, moyaiMetrics, withSpan } from "../telemetry.js"
import type { SandboxProvider } from "./opensandbox.js"
import type { CheckpointStorage } from "./storage.js"
import { GitHubAccess } from "../github.js"

export class SessionOrchestrator {
  private readonly bus = new EventEmitter()
  private readonly harnesses = new Map<string, HarnessEntry>(
    DEFAULT_HARNESSES.map((h) => [h.id, h]),
  )
  private readonly blueprints = new Map<string, Blueprint>()
  private reaperTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly sandboxes: SandboxProvider,
    private readonly storage: CheckpointStorage,
    private readonly gateway: LiteLLMGateway,
    private readonly github: GitHubAccess = new GitHubAccess(config),
  ) {
    for (const blueprint of DEFAULT_BLUEPRINTS) {
      const resources = config.blueprintResources?.[blueprint.id]
      this.blueprints.set(blueprint.id, {
        ...blueprint,
        cpuLimit: resources?.cpu ?? blueprint.cpuLimit,
        memoryLimit: resources?.memory ?? blueprint.memoryLimit,
      })
    }
    this.bus.setMaxListeners(500)
  }

  listHarnesses(): HarnessEntry[] {
    return [...this.harnesses.values()]
  }

  getHarness(id: string): HarnessEntry {
    const h = this.harnesses.get(id)
    if (!h) throw new Error(`Unknown harness '${id}'`)
    return h
  }

  listBlueprints(): Blueprint[] {
    return [...this.blueprints.values()]
  }

  getBlueprint(id: string): Blueprint {
    const b = this.blueprints.get(id)
    if (!b) throw new Error(`Unknown blueprint '${id}'`)
    return b
  }

  subscribe(sessionId: string, listener: (event: SessionEvent) => void): () => void {
    const channel = `session:${sessionId}`
    this.bus.on(channel, listener)
    return () => this.bus.off(channel, listener)
  }

  private async emitEvent(
    sessionId: string,
    runId: string | null,
    kind: SessionEventKind,
    payload: Record<string, unknown>,
  ): Promise<SessionEvent> {
    const evt = await this.store.appendEvent(sessionId, runId, kind, payload)
    this.bus.emit(`session:${sessionId}`, evt)
    return evt
  }

  async createSession(params: {
    userId: string
    teamId?: string | null
    title?: string
    harnessId?: string
    blueprintId?: string
    modelId?: string
    folderId?: string | null
    parentSessionId?: string | null
    linkedFromSessionId?: string | null
    botId?: string | null
  }): Promise<Session> {
    return withSpan(
      "moyai.session.create",
      {
        "moyai.user_id": params.userId,
        "moyai.harness_id": params.harnessId ?? "claude-code",
        "moyai.blueprint_id": params.blueprintId ?? "portable-default",
      },
      async (span) => {
        const account = await this.gateway.login?.account(params.userId)
        const harness = this.getHarness(params.harnessId ?? "claude-code")
        const blueprint = this.getBlueprint(params.blueprintId ?? "portable-default")
        const now = new Date().toISOString()
        const session: Session = {
          id: `sess-${randomUUID()}`,
          title: params.title?.trim() || "New session",
          userId: params.userId,
          teamId: account ? account.user.teamId : params.teamId ?? null,
          folderId: params.folderId ?? null,
          parentSessionId: params.parentSessionId ?? null,
          linkedFromSessionId: params.linkedFromSessionId ?? null,
          botId: params.botId ?? null,
          harnessId: harness.id,
          blueprintId: blueprint.id,
          modelId: params.modelId ?? this.config.defaultModel,
          runtimeProfile: blueprint.runtimeProfile,
          status: "idle",
          nativeSessionId: null,
          sandboxId: null,
          sandboxEndpoint: null,
          writerEpoch: 0,
          latestCheckpointKey: null,
          latestEventSeq: 0,
          lastActiveAt: now,
          createdAt: now,
          updatedAt: now,
        }
        span.setAttribute("moyai.session_id", session.id)
        return this.store.createSession(session)
      },
    )
  }

  /**
   * Starts a turn in the background, independent of client HTTP/SSE connection.
   * Deduplicates on operationKey so retries never duplicate runs.
   */
  async startTurn(params: {
    sessionId: string
    interactive?: boolean
    prompt: string
    modelId?: string
    operationKey?: string
    userId: string
    teamId?: string | null
  }): Promise<{ run: Run; deduplicated: boolean }> {
    const session = await this.store.getSession(params.sessionId)
    if (!session) throw new Error(`Session ${params.sessionId} not found`)

    const operationKey = params.operationKey ?? `op-${randomUUID()}`
    const existing = await this.store.findRunByOperationKey(session.id, operationKey)
    if (existing) {
      return { run: existing, deduplicated: true }
    }

    const modelId = params.modelId ?? session.modelId
    if (modelId !== session.modelId) {
      await this.store.updateSession(session.id, { modelId })
    }

    const run: Run = {
      id: `run-${randomUUID()}`,
      sessionId: session.id,
      operationKey,
      status: "queued",
      prompt: params.prompt,
      harnessId: session.harnessId,
      modelId,
      sandboxId: session.sandboxId,
      writerEpoch: session.writerEpoch,
      traceId: null,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    }
    await this.store.createRun(run)
    await this.emitEvent(session.id, run.id, "user_message", {
      text: params.prompt,
      userId: params.userId,
    })

    // Fire-and-forget: execution is independent of client connection, while
    // preserving the originating OTel trace context so the entire turn is one trace.
    const parentContext = context.active()
    void context.with(parentContext, () =>
      this.executeRun(session.id, run, params.userId, params.teamId ?? session.teamId, params.interactive === true),
    )
    return { run, deduplicated: false }
  }

  private async executeRun(
    sessionId: string,
    run: Run,
    userId: string,
    teamId: string | null,
    interactive: boolean,
  ): Promise<void> {
    let repositoryToken = ""
    const relayTokens: string[] = []

    try {
      await withSpan(
        "moyai.session.run",
        {
          "moyai.session_id": sessionId,
          "moyai.run_id": run.id,
          "moyai.user_id": userId,
          "moyai.harness_id": run.harnessId,
          "moyai.model_id": run.modelId,
          "moyai.interactive": interactive,
        },
        async (span, traceparent) => {
          const spanCtx = span.spanContext()
          const traceId = isSpanContextValid(spanCtx) ? spanCtx.traceId : null
          await this.store.updateRun(run.id, { traceId, status: "running" })
          const startedAt = Date.now()
          let firstTokenRecorded = false

          let session = await this.store.getSession(sessionId)
          if (!session) throw new Error(`Session ${sessionId} not found`)

          if (this.gateway.login && session.userId !== userId) throw new Error("Session owner mismatch")
          // Only user-initiated chat turns can use their delegated MCP tools.
          const access = await this.gateway.runnerAccess(userId, run.id, traceparent, interactive && !session.botId)
          if (this.gateway.login) relayTokens.push(access.gatewayApiKey)
          if (access.gatewayMcpToken) relayTokens.push(access.gatewayMcpToken)
          const harness = this.getHarness(session.harnessId)
          const blueprint = this.getBlueprint(session.blueprintId)

          // Allocate warm sandbox if not currently bound
          let restoreUrl: string | null = null
          if (!session.sandboxId || !session.sandboxEndpoint) {
            await this.store.updateSession(sessionId, { status: "allocating" })
            const epoch = await this.store.incrementWriterEpoch(sessionId)
            const allocated = await this.sandboxes.allocate(sessionId, blueprint)

            if (session.latestCheckpointKey) {
              restoreUrl = await this.storage.getDownloadUrl(session.latestCheckpointKey)
            }

            session = (await this.store.updateSession(sessionId, {
              sandboxId: allocated.sandboxId,
              sandboxEndpoint: allocated.endpoint,
              writerEpoch: epoch,
              status: "running",
            }))!

            await this.store.updateRun(run.id, {
              sandboxId: allocated.sandboxId,
              writerEpoch: epoch,
            })

            await this.emitEvent(
              sessionId,
              run.id,
              restoreUrl ? "sandbox_resumed" : "sandbox_allocated",
              {
                sandboxId: allocated.sandboxId,
                fromWarmPool: allocated.fromWarmPool,
                profile: allocated.profile,
                writerEpoch: epoch,
              },
            )
          } else {
            await this.store.updateSession(sessionId, { status: "running" })
            await this.store.updateRun(run.id, {
              sandboxId: session.sandboxId,
              writerEpoch: session.writerEpoch,
            })
          }

          if (session.sandboxId) {
            span.setAttribute("moyai.sandbox_id", session.sandboxId)
          }

          const handoff = await this.buildHarnessHandoff(session, run)
          const repositories = await this.github.workspaceContext(session.userId)
          repositoryToken = repositories.env.GH_TOKEN ?? ""
          const priorEvents = await this.store.listEvents(sessionId)
          const history: Array<{ role: "user" | "assistant"; content: string }> = []
          for (const ev of priorEvents) {
            if (ev.runId === run.id) continue
            if (ev.kind === "user_message" && typeof ev.payload.text === "string") {
              history.push({ role: "user", content: ev.payload.text })
            } else if (ev.kind === "assistant_message" && typeof ev.payload.text === "string") {
              history.push({ role: "assistant", content: ev.payload.text })
            }
          }

          let finalText = ""

          await withSpan(
            "moyai.sandbox.turn",
            {
              "moyai.session_id": sessionId,
              "moyai.run_id": run.id,
              "moyai.sandbox_id": session.sandboxId ?? "",
              "moyai.harness_id": harness.id,
              "moyai.model_id": run.modelId,
            },
            async (turnSpan, turnTraceparent) => {
              const attribution = this.gateway.buildAttributionHeaders({
                userId,
                teamId: this.gateway.login ? access.teamId : teamId,
                sessionId,
                runId: run.id,
                harnessId: harness.id,
                traceparent: turnTraceparent || traceparent || undefined,
                tracestate: currentTracestate(),
              })

              const res = await fetch(`${session.sandboxEndpoint}/turns`, {
                method: "POST",
                headers: injectTraceHeaders({ "content-type": "application/json" }),
                body: JSON.stringify({
                  sessionId,
                  runId: run.id,
                  writerEpoch: session.writerEpoch,
                  prompt: [repositories.promptPrefix, handoff.prompt].filter(Boolean).join("\n\n"),
                  history,
                  harness,
                  modelId: run.modelId,
                  nativeSessionId: session.nativeSessionId,
                  gatewayBaseUrl: access.gatewayBaseUrl,
                  gatewayApiKey: access.gatewayApiKey,
                  gatewayMcpToken: access.gatewayMcpToken,
                  attribution,
                  restoreUrl,
                  workspaceFiles: { ...handoff.workspaceFiles, ...repositories.workspaceFiles },
                  env: {
                    ...blueprint.env,
                    ...repositories.env,
                    ...(!this.gateway.login && this.config.anthropicApiKey
                      ? { ANTHROPIC_API_KEY: this.config.anthropicApiKey }
                      : {}),
                  },
                }),
              })

              turnSpan.setAttribute("http.response.status_code", res.status)
              if (!res.ok || !res.body) {
                throw new Error(`Runner error (${res.status}): ${await res.text().catch(() => "")}`)
              }

              const reader = res.body.getReader()
              const decoder = new TextDecoder()
              let buffer = ""

              while (true) {
                const { value, done } = await reader.read()
                if (done) break
                buffer += decoder.decode(value, { stream: true })
                const lines = buffer.split("\n")
                buffer = lines.pop() ?? ""
                for (const line of lines) {
                  if (!line.trim()) continue
                  // Redact accidental complete-token echoes before persisting events.
                  const ev = JSON.parse(redactTokens(line, repositoryToken, ...relayTokens)) as RunnerStreamEvent
                  if (ev.type === "native_session") {
                    span.addEvent("native_session", { "moyai.native_session_id": ev.nativeSessionId })
                    await this.store.updateSession(sessionId, {
                      nativeSessionId: ev.nativeSessionId,
                    })
                  } else if (ev.type === "delta") {
                    if (!firstTokenRecorded) {
                      firstTokenRecorded = true
                      const ttfoMs = Date.now() - startedAt
                      span.addEvent("first_token", { "moyai.time_to_first_output_ms": ttfoMs })
                      moyaiMetrics.timeToFirstOutputMs.record(ttfoMs, {
                        harness: harness.id,
                        profile: session.runtimeProfile,
                      })
                    }
                    finalText += ev.text
                    await this.emitEvent(sessionId, run.id, "assistant_delta", { text: ev.text })
                  } else if (ev.type === "tool_call") {
                    span.addEvent("tool_call", { "moyai.tool.call_id": ev.callId, "moyai.tool.name": ev.name })
                    await this.emitEvent(sessionId, run.id, "tool_call", {
                      callId: ev.callId,
                      name: ev.name,
                      input: ev.input,
                    })
                  } else if (ev.type === "tool_result") {
                    span.addEvent("tool_result", { "moyai.tool.call_id": ev.callId, "moyai.tool.is_error": ev.isError })
                    await this.emitEvent(sessionId, run.id, "tool_result", {
                      callId: ev.callId,
                      output: ev.output,
                      isError: ev.isError,
                    })
                  } else if (ev.type === "approval_request") {
                    span.addEvent("approval_request", {
                      "moyai.approval_id": ev.approvalId,
                      "moyai.tool.name": ev.toolName,
                    })
                    await this.store.createApproval({
                      id: ev.approvalId,
                      sessionId,
                      runId: run.id,
                      toolName: ev.toolName,
                      summary: ev.summary,
                      input: ev.input,
                      status: "pending",
                      decidedBy: null,
                      decidedAt: null,
                      createdAt: new Date().toISOString(),
                    })
                    await this.emitEvent(sessionId, run.id, "approval_request", {
                      approvalId: ev.approvalId,
                      toolName: ev.toolName,
                      summary: ev.summary,
                      input: ev.input,
                    })
                  } else if (ev.type === "status") {
                    await this.emitEvent(sessionId, run.id, "status", { message: ev.message })
                  } else if (ev.type === "complete") {
                    finalText = ev.text || finalText
                  } else if (ev.type === "error") {
                    throw new Error(ev.message)
                  }
                }
              }
            },
            { kind: SpanKind.CLIENT },
          )

          await this.emitEvent(sessionId, run.id, "assistant_message", { text: finalText })
          await this.store.updateRun(run.id, {
            status: "completed",
            finishedAt: new Date().toISOString(),
          })
          await this.store.updateSession(sessionId, { status: "idle" })
        },
      )
    } catch (err) {
      const message = redactTokens(err instanceof Error ? err.message : String(err), repositoryToken, ...relayTokens)
      moyaiMetrics.runFailures.add(1, { harness: run.harnessId })
      await this.store.updateRun(run.id, {
        status: "failed",
        error: message,
        finishedAt: new Date().toISOString(),
      })
      await this.store.updateSession(sessionId, { status: "failed" })
      await this.emitEvent(sessionId, run.id, "error", { message })
    }
  }

  async interruptSession(sessionId: string): Promise<boolean> {
    return withSpan("moyai.session.interrupt", { "moyai.session_id": sessionId }, async (span) => {
      const session = await this.store.getSession(sessionId)
      if (!session?.sandboxEndpoint) return false
      const runs = await this.store.listRuns(sessionId)
      const active = runs.find((r) => r.status === "running" || r.status === "waiting_approval")
      if (!active) return false
      span.setAttribute("moyai.run_id", active.id)
      const res = await fetch(`${session.sandboxEndpoint}/turns/${active.id}/interrupt`, {
        method: "POST",
        headers: injectTraceHeaders(),
      })
      if (res.ok) {
        await this.store.updateRun(active.id, {
          status: "interrupted",
          finishedAt: new Date().toISOString(),
        })
        await this.store.updateSession(sessionId, { status: "idle" })
        await this.emitEvent(sessionId, active.id, "status", { message: "Run interrupted by user" })
        return true
      }
      return false
    })
  }

  async decideApproval(approvalId: string, approved: boolean, userId: string, reason?: string) {
    return withSpan(
      "moyai.approval.decide",
      { "moyai.approval_id": approvalId, "moyai.approval.approved": approved, "moyai.user_id": userId },
      async (span) => {
        const approval = await this.store.getApproval(approvalId)
        if (!approval) throw new Error(`Approval ${approvalId} not found`)
        if (approval.status !== "pending") throw new Error("Approval already decided")
        span.setAttribute("moyai.session_id", approval.sessionId)
        span.setAttribute("moyai.run_id", approval.runId)
        const session = await this.store.getSession(approval.sessionId)
        if (!session?.sandboxEndpoint) throw new Error("Session sandbox is not active")

        const endpoint = new URL(session.sandboxEndpoint)
        const approveUrl = new URL(`/approvals/${encodeURIComponent(approvalId)}/decide`, endpoint)
        // ACP can call the relay as soon as it receives either decision, before
        // the runner's HTTP response reaches us. Commit the transition first.
        const updated = await this.store.changeApproval(approval, session, {
          status: approved ? "approved" : "denied",
          decidedBy: userId,
          decidedAt: new Date().toISOString(),
        })
        if (!updated) throw new Error("Approval is no longer active")
        try {
          const res = await fetch(approveUrl, {
            method: "POST",
            headers: injectTraceHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ approvalId, approved, reason }),
          })
          if (!res.ok) throw new Error(`Runner rejected approval decision (${res.status})`)
        } catch (error) {
          await this.store.changeApproval(updated, session, { status: "pending", decidedBy: null, decidedAt: null })
          throw error
        }
        await this.emitEvent(session.id, approval.runId, "approval_decision", {
          approvalId,
          approved,
          decidedBy: userId,
          reason,
        })
        return updated
      },
    )
  }

  /**
   * Checkpoints workspace + native harness state to durable storage and releases the sandbox.
   * Per spec: checks active-work probe first; retains sandbox if checkpoint fails.
   */
  async checkpointAndRelease(sessionId: string): Promise<{ checkpointKey: string }> {
    return withSpan("moyai.sandbox.checkpoint", { "moyai.session_id": sessionId }, async () => {
      const session = await this.store.getSession(sessionId)
      if (!session || !session.sandboxId || !session.sandboxEndpoint) {
        throw new Error(`Session ${sessionId} has no active sandbox to checkpoint`)
      }

      const activity = await this.sandboxes.checkActivity(session.sandboxEndpoint)
      if (!activity.canRelease) {
        throw new Error(activity.reason ?? "Cannot release sandbox while work is active")
      }

      const harness = this.getHarness(session.harnessId)
      const checkpointKey = `checkpoints/${session.id}/epoch-${session.writerEpoch}-${Date.now()}.tar.gz`
      const uploadUrl = await this.storage.getUploadUrl(checkpointKey)
      const started = Date.now()

      await this.store.updateSession(sessionId, { status: "checkpointing" })
      try {
        const res = await fetch(`${session.sandboxEndpoint}/checkpoint`, {
          method: "POST",
          headers: injectTraceHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({
            sessionId: session.id,
            writerEpoch: session.writerEpoch,
            uploadUrl,
            nativeStatePaths: harness.nativeStatePaths,
          }),
        })
        if (!res.ok) {
          throw new Error(`Checkpoint failed (${res.status}): ${await res.text()}`)
        }
      } catch (err) {
        // Persistence-failure retention: keep sandbox bound so work is never lost!
        await this.store.updateSession(sessionId, { status: "idle" })
        throw err
      }

      moyaiMetrics.checkpointLatencyMs.record(Date.now() - started, {
        harness: harness.id,
        profile: session.runtimeProfile,
      })

      const sandboxId = session.sandboxId
      await this.store.updateSession(sessionId, {
        latestCheckpointKey: checkpointKey,
        sandboxId: null,
        sandboxEndpoint: null,
        status: "paused",
      })
      await this.sandboxes.release(sandboxId)

      await this.emitEvent(sessionId, null, "sandbox_checkpointed", { checkpointKey })
      await this.emitEvent(sessionId, null, "sandbox_released", { sandboxId })
      return { checkpointKey }
    })
  }

  /**
   * Switching harnesses creates a linked session rather than pretending mid-session
   * compatibility across different native harness runtimes (per Notion spec).
   */
  async switchHarness(params: {
    sessionId: string
    harnessId: string
    modelId?: string
    blueprintId?: string
    userId: string
  }): Promise<Session> {
    return withSpan(
      "moyai.session.switch_harness",
      {
        "moyai.session_id": params.sessionId,
        "moyai.target_harness_id": params.harnessId,
        "moyai.user_id": params.userId,
      },
      async (span) => {
        const source = await this.store.getSession(params.sessionId)
        if (!source) throw new Error(`Session ${params.sessionId} not found`)

        // Checkpoint source workspace if active so linked session inherits files
        let checkpointKey = source.latestCheckpointKey
        if (source.sandboxId && source.sandboxEndpoint && source.status === "idle") {
          try {
            const result = await this.checkpointAndRelease(source.id)
            checkpointKey = result.checkpointKey
          } catch {
            // continue with previous checkpoint if active
          }
        }

        const linked = await this.createSession({
          userId: params.userId,
          teamId: source.teamId,
          title: `${source.title} (${params.harnessId})`,
          harnessId: params.harnessId,
          blueprintId: params.blueprintId ?? source.blueprintId,
          modelId: params.modelId ?? source.modelId,
          folderId: source.folderId,
          linkedFromSessionId: source.id,
        })
        span.setAttribute("moyai.linked_session_id", linked.id)

        if (checkpointKey) {
          await this.store.updateSession(linked.id, { latestCheckpointKey: checkpointKey })
        }

        const sourceHarnessName = this.harnesses.get(source.harnessId)?.name ?? source.harnessId
        const targetHarnessName = this.harnesses.get(params.harnessId)?.name ?? params.harnessId
        const priorEvents = await this.store.listEvents(source.id)
        for (const ev of priorEvents) {
          if (
            ev.kind === "user_message" ||
            ev.kind === "assistant_message" ||
            ev.kind === "tool_call" ||
            ev.kind === "tool_result" ||
            ev.kind === "error"
          ) {
            const payload =
              ev.kind === "assistant_message"
                ? {
                    ...ev.payload,
                    harnessId: ev.payload.harnessId ?? source.harnessId,
                    harnessName: ev.payload.harnessName ?? sourceHarnessName,
                  }
                : ev.payload
            await this.emitEvent(linked.id, null, ev.kind, payload)
          }
        }
        await this.emitEvent(linked.id, null, "status", {
          message: `Switched agent from ${sourceHarnessName} to ${targetHarnessName}`,
        })

        await this.emitEvent(source.id, null, "harness_switched", {
          linkedSessionId: linked.id,
          targetHarnessId: params.harnessId,
        })
        return (await this.store.getSession(linked.id))!
      },
    )
  }

  /**
   * On turn 1 of a session forked via switchHarness, writes the prior session's
   * transcript into `.moyai/handoff-context.md` in the workspace (alongside the
   * prior harness's native state directory already restored from the checkpoint)
   * and wraps the prompt so the new harness reads that context before answering.
   */
  private async buildHarnessHandoff(
    session: Session,
    run: Run,
  ): Promise<{ prompt: string; workspaceFiles: Record<string, string> }> {
    if (!session.linkedFromSessionId) {
      return { prompt: run.prompt, workspaceFiles: {} }
    }
    const runs = await this.store.listRuns(session.id)
    if (runs.length > 1) {
      return { prompt: run.prompt, workspaceFiles: {} }
    }

    const source = await this.store.getSession(session.linkedFromSessionId)
    if (!source) {
      return { prompt: run.prompt, workspaceFiles: {} }
    }

    const sourceHarness = this.harnesses.get(source.harnessId)
    const sourceHarnessName = sourceHarness?.name ?? source.harnessId
    const statePaths = sourceHarness?.nativeStatePaths ?? []
    const sourceEvents = await this.store.listEvents(source.id)

    const transcriptLines: string[] = [
      `# Prior Session Handoff`,
      ``,
      `- **Source Session:** ${source.title} (\`${source.id}\`)`,
      `- **Previous Harness:** ${sourceHarnessName} (\`${source.harnessId}\`)`,
      ...(statePaths.length > 0
        ? [`- **Previous Harness State Paths in Workspace:** ${statePaths.map((p) => `\`${p}\``).join(", ")}`]
        : []),
      ``,
      `## Conversation Transcript`,
      ``,
    ]

    let hasMessages = false
    for (const evt of sourceEvents) {
      if (evt.kind === "user_message") {
        hasMessages = true
        transcriptLines.push(`### User`, ``, String(evt.payload.text ?? ""), ``)
      } else if (evt.kind === "assistant_message") {
        hasMessages = true
        transcriptLines.push(`### Assistant (${sourceHarnessName})`, ``, String(evt.payload.text ?? ""), ``)
      } else if (evt.kind === "tool_call") {
        hasMessages = true
        transcriptLines.push(
          `> Tool call \`${String(evt.payload.name ?? "tool")}\`: \`${JSON.stringify(evt.payload.input ?? {})}\``,
          ``,
        )
      }
    }

    if (!hasMessages) {
      transcriptLines.push(`(No prior conversation messages recorded.)`, ``)
    }

    const handoffPath = ".moyai/handoff-context.md"
    const stateNote =
      statePaths.length > 0
        ? ` and the previous harness's state directory (${statePaths.map((p) => `\`${p}\``).join(", ")}) is preserved in the workspace`
        : ""

    const injectedPrompt = [
      `[Moyai Harness Handoff]`,
      `This session was switched from a previous ${sourceHarnessName} session ("${source.title}", id: ${source.id}).`,
      `The prior conversation transcript has been written to \`${handoffPath}\` in your workspace${stateNote}.`,
      `Read \`${handoffPath}\` (and inspect the previous harness state directory if needed) to carry over context before answering the user's request below.`,
      ``,
      `User request:`,
      run.prompt,
    ].join("\n")

    return {
      prompt: injectedPrompt,
      workspaceFiles: {
        [handoffPath]: transcriptLines.join("\n"),
      },
    }
  }

  startIdleReaper(intervalMs = 30_000): void {
    if (this.reaperTimer) return
    this.reaperTimer = setInterval(() => {
      void this.reapIdleSessions()
    }, intervalMs)
    this.reaperTimer.unref()
  }

  stopIdleReaper(): void {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer)
      this.reaperTimer = null
    }
  }

  async reapIdleSessions(): Promise<number> {
    const sessions = await this.store.listSessions()
    const now = Date.now()
    let released = 0
    for (const s of sessions) {
      if (s.status !== "idle" || !s.sandboxId || !s.sandboxEndpoint) continue
      const blueprint = this.blueprints.get(s.blueprintId)
      const timeoutMs =
        (blueprint?.idleTimeoutSeconds ?? this.config.sandboxIdleTimeoutSeconds) * 1000
      if (now - new Date(s.lastActiveAt).getTime() < timeoutMs) continue
      try {
        await this.checkpointAndRelease(s.id)
        released += 1
      } catch {
        // Active work vetoed release or checkpoint failed -> retain sandbox
      }
    }
    return released
  }
}

function redactTokens(value: string, ...tokens: string[]): string {
  for (const token of tokens) if (token) value = value.replaceAll(token, "[REDACTED]")
  return value
}

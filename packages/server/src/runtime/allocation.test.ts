import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { Sandbox, SandboxApiException, SandboxManager, type SandboxInfo } from "@alibaba-group/opensandbox"
import { createRunnerApp } from "@moyai/runner"
import { metrics, trace } from "@opentelemetry/api"
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { BotSchema, DEFAULT_BLUEPRINTS, type RunnerTurnRequest } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { PostgresStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { GitHubAccess, GitHubAccessError } from "../github.js"
import { SecretBox } from "../workspace/messages.js"
import type { WorkspaceTools } from "../credentials/slack.js"
import { RunnerDisconnected, SessionOrchestrator, toolFirstProgress } from "./lifecycle.js"
import { OpenSandboxProvider, type SandboxProvider } from "./opensandbox.js"
import { wakePrefix } from "./tasks.js"
import { LocalWarmSlots } from "./warm-slots.js"
import { botStore } from "../plugins/bots/store.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

for (const [scenario, expected] of [
  ["confirmed on disconnect", /sandbox ran out of memory \(1Gi limit\)/i],
  ["confirmed after reattachment retries", /sandbox ran out of memory \(configured limit: 4Gi\)/i],
  ["confirmed when reattachment finds a failed sandbox", /sandbox ran out of memory \(configured limit: 4Gi\)/i],
  ["unconfirmed exit 137", /runner result unavailable/i],
] as const) it(`reports a submitted turn's runner loss: ${scenario}`, { skip: !databaseUrl }, async t => {
  const store = new PostgresStore(databaseUrl!)
  await store.init()
  const config = {
    ...loadConfig({
      DATABASE_URL: databaseUrl,
      MOYAI_TEMPORAL_ENABLED: "true",
      OPENSANDBOX_DOMAIN: "opensandbox.test",
    }),
    blueprintResources: { "portable-default": { memory: "4Gi" } },
  }
  const provider = new OpenSandboxProvider(config)
  const sessions = new SessionOrchestrator(config, store, provider, {} as never, new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: "sandbox-oom-test" })
  t.after(async () => {
    await provider.close()
    await store.deleteSession(session.id)
    await store.close()
  })
  const sandboxId = "oom-sandbox"
  const endpoint = "http://runner.test"
  const staleOnReattach = scenario === "confirmed when reattachment finds a failed sandbox"
  const allocate = t.mock.method(provider, "allocate", async () => ({ sandboxId, endpoint, fromWarmPool: false, profile: "portable" }))
  if (!staleOnReattach) t.mock.method(provider, "connect", async () => ({ endpoint }))
  const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
  t.mock.method(provider, "renew", async () => {})
  t.mock.method(provider, "checkActivity", async () => ({
    activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 0, sessionId: null,
    turnAdmissionScope: "test-scope",
  }))
  const status = t.mock.method(SandboxManager.prototype, "getSandboxInfo", async (id: string) => {
    assert.equal(id, sandboxId)
    if ((staleOnReattach || scenario === "confirmed after reattachment retries") && status.mock.callCount() === 0) {
      return { id, status: { state: "Running" } }
    }
    return { id, metadata: scenario === "confirmed on disconnect" ? { "moyai.memory-limit": "1Gi" } : {},
      status: { state: "Failed", reason: "ContainerFailed",
        message: "1/1 observed pods failed; sample detail=Pod oom-sandbox-0 container sandbox exited with code 137"
          + (scenario === "unconfirmed exit 137" ? " (SIGKILL)" : " (OOMKilled)") } }
  })
  const requests: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(url)
    if (url.endsWith("/interrupt")) return Response.json({ ok: false })
    throw new TypeError("runner stream disconnected")
  })
  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Test" })
  const command = { id: run.id, runId: run.id, sessionId: session.id, kind: "turn" as const }
  const execution = sessions.recoverTurn(command, new AbortController().signal)
  if (scenario === "confirmed on disconnect") await execution
  else {
    let workerId: string | undefined
    await assert.rejects(execution, error => {
      if (!(error instanceof Error) || !("workerId" in error) || typeof error.workerId !== "string") return false
      workerId = error.workerId
      return true
    })
    if (staleOnReattach) await sessions.recoverTurn(command, new AbortController().signal)
    else await sessions.failDisconnectedTurn(command, workerId!)
  }
  const failed = await store.getRun(run.id)
  assert.equal(failed?.status, "failed")
  assert.match(failed?.error ?? "", expected)
  assert.equal(requests.filter(url => url === `${endpoint}/turns/${run.id}/interrupt`).length,
    scenario === "unconfirmed exit 137" ? 1 : 0)
  const errors = (await store.listEvents(session.id)).filter(event => event.runId === run.id && event.kind === "error")
  assert.deepEqual(errors.map(event => event.payload.message), [failed?.error])
  // The next turn's prompt tells the agent the killed turn never finished.
  const notice = (await store.getSession(session.id))?.workspaceRestartNotice ?? ""
  assert.match(notice, /previous turn stopped before it finished/i)
  assert.ok(notice.includes(failed!.error!))
  assert.equal(status.mock.callCount(), staleOnReattach ? 3 : scenario === "confirmed on disconnect" ? 1 : 2)
  assert.equal(requests.filter(url => url === endpoint + "/turns").length, 1)
  if (staleOnReattach) {
    const current = await store.getSession(session.id)
    assert.equal(current?.sandboxId, null)
    assert.equal(current?.sandboxEndpoint, null)
    assert.equal(allocate.mock.callCount(), 1)
    assert.deepEqual(kill.mock.calls.map(call => call.arguments), [[sandboxId]])
  }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

for (const rejectCatalog of [false, true]) {
  it(rejectCatalog ? "consumes a GitHub rejection while allocation is pending" :
    "refreshes a GitHub token that expires while allocating a sandbox", { skip: !databaseUrl }, async t => {
    const store = new PostgresStore(databaseUrl!)
    t.after(() => store.close())
    await store.init()
    const secret = randomBytes(32).toString("hex")
    const config = loadConfig({
      DATABASE_URL: databaseUrl, MOYAI_TEMPORAL_ENABLED: "true", MOYAI_SESSION_SECRET: secret,
      GITHUB_USER_APP_CLIENT_ID: "test-client", GITHUB_USER_APP_CLIENT_SECRET: randomBytes(32).toString("hex"),
    })
    let now = Date.now()
    const oldToken = randomBytes(32).toString("hex")
    const newToken = randomBytes(32).toString("hex")
    const refreshToken = randomBytes(32).toString("hex")
    const userId = "allocation-github-test"
    const grantKey = `workspace:github:link:${userId}`
    const box = new SecretBox(secret, "moyai-github-v1")
    await store.updateGatewayGrant(grantKey, async () => box.seal(grantKey, {
      clientId: "test-client", login: "test-account", token: oldToken, expires: now + 31_000, refreshToken,
    }))
    t.after(async () => {
      const cleanup = new PostgresStore(databaseUrl!)
      try { await cleanup.updateGatewayGrant(grantKey, async () => null) } finally { await cleanup.close() }
    })
    const catalogStarted = deferred<void>()
    const catalog = deferred<Response>()
    const githubFetch = t.mock.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname
      if (path === "/user/repos") {
        const auth = new Headers(init?.headers).get("authorization")
        if (auth === `Bearer ${newToken}`) return Response.json([])
        assert.equal(auth, `Bearer ${oldToken}`)
        catalogStarted.resolve()
        return catalog.promise
      }
      if (path === "/user") return Response.json({ id: 42, login: "test-account" })
      assert.equal(path, "/login/oauth/access_token")
      assert.equal(JSON.parse(String(init?.body)).refresh_token, refreshToken)
      return Response.json({ access_token: newToken, expires_in: 3600 })
    })
    const github = new GitHubAccess(config, githubFetch, () => now, store)
    const allocationStarted = deferred<void>()
    const allocation = deferred<void>()
    const sandboxes: SandboxProvider = {
      allocate: async () => {
        allocationStarted.resolve()
        await allocation.promise
        return { sandboxId: "github-allocation", endpoint: "http://runner.test", fromWarmPool: false, profile: "portable" }
      },
      release: async () => {},
      checkActivity: async () => ({ activeTurns: 0, backgroundProcesses: 0, canRelease: true,
        writerEpoch: 0, sessionId: null, turnAdmissionScope: "test-scope" }),
      status: () => ({ provider: "opensandbox", profile: "portable", warmAvailable: 0, boundActive: 0, totalCapacity: 1 }),
      close: async () => {},
    }
    const gateway = new LiteLLMGateway(config)
    t.mock.method(gateway, "directModelMetadata", async () => undefined)
    const sessions = new SessionOrchestrator(config, store, sandboxes, {} as never, gateway, github)
    const session = await sessions.createSession({ userId })
    t.after(async () => {
      const cleanup = new PostgresStore(databaseUrl!)
      try { await cleanup.deleteSession(session.id) } finally { await cleanup.close() }
    })
    let runnerEnv: Record<string, string> | undefined
    const submit = t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
      assert.equal(url, "http://runner.test/turns")
      const { env } = JSON.parse(String(options?.body))
      runnerEnv = env
      return new Response(JSON.stringify({ type: "complete", text: "Done" }) + "\n")
    })
    const { run } = await sessions.startTurn({ sessionId: session.id, userId, prompt: "Test", initiator: { source: "web", userId } })
    const executing = sessions.recoverTurn({ id: run.id, runId: run.id, sessionId: session.id, kind: "turn" }, new AbortController().signal)
    await allocationStarted.promise
    const overlapped = await Promise.race([catalogStarted.promise.then(() => true), delay(100, false)])
    if (rejectCatalog) catalog.reject(new Error("github unavailable during allocation"))
    else catalog.resolve(Response.json([]))
    await new Promise(resolve => setImmediate(resolve))
    now += 180_000
    allocation.resolve()
    await executing
    assert.equal(overlapped, true)
    const completed = await store.getRun(run.id)
    assert.equal(completed?.status, rejectCatalog ? "failed" : "completed", completed?.error ?? undefined)
    assert.equal(submit.mock.callCount(), rejectCatalog ? 0 : 1)
    if (rejectCatalog) assert.match(completed?.error ?? "", /GitHub could not be reached/)
    else {
      assert.ok(runnerEnv)
      assert.equal(runnerEnv.GH_TOKEN, undefined)
      assert.equal(runnerEnv.GITHUB_TOKEN, undefined)
      assert.deepEqual(JSON.parse(runnerEnv.MOYAI_GIT_COMMITTER!),
        { name: "test-account", email: "42+test-account@users.noreply.github.com" })
    }
    assert.equal(githubFetch.mock.callCount(), rejectCatalog ? 1 : 4)
  })
}

it("traces warm turn pre-submit stages before sending POST /turns", { skip: !databaseUrl }, async t => {
  const exporter = new InMemorySpanExporter()
  const tracing = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  tracing.register()
  t.after(async () => { await tracing.shutdown(); trace.disable() })
  const reader = new class extends MetricReader {
    protected async onForceFlush() {}
    protected async onShutdown() {}
  }()
  const meterProvider = new MeterProvider({ readers: [reader] })
  assert.equal(metrics.setGlobalMeterProvider(meterProvider), true)
  t.after(async () => { metrics.disable(); await meterProvider.shutdown() })
  const store = new PostgresStore(databaseUrl!)
  await store.init()
  const config = loadConfig({ DATABASE_URL: databaseUrl, MOYAI_TEMPORAL_ENABLED: "true" })
  const sandboxId = "warm-sandbox"
  const endpoint = "http://runner.test"
  let allocated!: () => void
  const allocating = new Promise<void>(resolve => { allocated = resolve })
  let finishAllocation!: () => void
  const allocationGate = new Promise<void>(resolve => { finishAllocation = resolve })
  let startedGitHub!: () => void
  const githubStarted = new Promise<void>(resolve => { startedGitHub = resolve })
  const github = new GitHubAccess(config)
  const workspaceContext = t.mock.method(github, "workspaceContext", async () => {
    startedGitHub()
    return { promptPrefix: "", env: {}, workspaceFiles: {} }
  })
  const sandboxes: SandboxProvider = {
    allocate: async () => {
      allocated()
      await allocationGate
      return { sandboxId, endpoint, fromWarmPool: true, profile: "portable" }
    },
    release: async () => {},
    renew: async () => {},
    checkActivity: async () => ({ activeTurns: 0, backgroundProcesses: 0, canRelease: true,
      writerEpoch: 0, sessionId: null, turnAdmissionScope: "test-scope" }),
    status: () => ({ provider: "opensandbox", profile: "portable", warmAvailable: 1, boundActive: 0, totalCapacity: 1 }),
    close: async () => {},
  }
  const gateway = new LiteLLMGateway(config)
  t.mock.method(gateway, "directModelMetadata", async () => undefined)
  const sessions = new SessionOrchestrator(config, store, sandboxes, {} as never, gateway, github)
  const session = await sessions.createSession({ userId: "warm-turn-trace-test" })
  t.after(async () => { await store.deleteSession(session.id); await store.close() })
  let atSubmit: string[] = []
  let reattachRun: string | undefined
  let fallbackRun: string | undefined
  let warmFollowUp: string | undefined
  let unobservedModel = false
  let deltas: string[] | undefined
  const submit = t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    if (reattachRun) {
      assert.match(url, new RegExp(`^http://runner[.]test/turns/${reattachRun}/events[?]`))
      assert.equal(options?.method ?? "GET", "GET")
    } else if (fallbackRun && (options?.method ?? "GET") === "GET") {
      assert.equal(new URL(url).searchParams.get("after"), "0")
      assert.equal(new URL(url).pathname, `/turns/${fallbackRun}/events`)
      return new Response(null, { status: 404 })
    } else {
      assert.equal(url, endpoint + "/turns")
      assert.equal(options?.method, "POST")
    }
    atSubmit = exporter.getFinishedSpans().map(span => span.name)
    if (warmFollowUp) {
      const events = (await store.listEvents(session.id)).filter(event => event.runId === warmFollowUp)
      assert.deepEqual(events.map(event => [event.kind, event.payload.status]), [
        ["user_message", undefined], ["status", "running"],
      ], "a warm follow-up must publish its start before runner output")
    }
    const compaction = warmFollowUp || fallbackRun ? [
      { type: "tool_call", callId: "compact", name: "Compact conversation", input: {} },
      { type: "tool_result", callId: "compact", output: "", isError: false },
    ] : []
    const output = warmFollowUp ? [] : (deltas ?? ["Warm turn worked"]).map((text, index) => ({ type: "delta", text,
      ...(fallbackRun || reattachRun || index ? {} : {
        ttfr: { preparationMs: 1, setupMs: 2, promptMs: 3, ...(unobservedModel ? {} : { modelMs: 2 }) },
      }) }))
    if (!fallbackRun && !reattachRun && !warmFollowUp) await delay(10)
    const lines = [...compaction, ...output, { type: "complete", text: deltas?.join("").trim() ?? "Warm turn worked" }]
      .map(event => JSON.stringify(event) + "\n")
    if (!deltas) return new Response(lines.join(""))
    // Scripted deltas arrive apart, so a wait after the first one is measurable.
    return new Response(new ReadableStream({
      async start(controller) {
        for (const [index, line] of lines.entries()) {
          if (index) await delay(30)
          controller.enqueue(new TextEncoder().encode(line))
        }
        controller.close()
      },
    }))
  })
  const execute = (runId: string) => sessions.recoverTurn({ id: runId, runId, sessionId: session.id, kind: "turn" }, new AbortController().signal)
  const principal = { source: "web" as const, userId: session.userId }
  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Test", initiator: principal })
  const executing = execute(run.id)
  await allocating
  const overlapped = await Promise.race([githubStarted.then(() => true), delay(100, false, { ref: false })])
  finishAllocation()
  await executing
  assert.equal(overlapped, true, "GitHub context should start while allocation is still pending")
  const completed = await store.getRun(run.id)
  assert.equal(completed?.status, "completed", completed?.error ?? undefined)
  assert.equal(submit.mock.callCount(), 1)
  const spans = exporter.getFinishedSpans()
  const runSpan = spans.find(span => span.name === "moyai.session.run")!
  const runStart = spans.find(span => span.name === "moyai.session.run.start")
  const admissionSpan = spans.find(span => span.name === "moyai.session.admission")
  assert.ok(runStart)
  assert.ok(admissionSpan)
  assert.ok(atSubmit.includes(runStart.name))
  assert.ok(atSubmit.includes(admissionSpan.name))
  assert.equal(admissionSpan.parentSpanId, runStart.spanContext().spanId)
  const requestSpan = spans.find(span => span.name === "moyai.session.build_request")
  const stages = ["bind_persist", "lease_renew.initial", "activity_probe", "build_request", "submit_write",
    "build_request.slack_auth", "build_request.gateway_access", "build_request.github_context"].map(name => "moyai.session." + name)
  t.diagnostic(JSON.stringify({ traceId: runSpan.spanContext().traceId,
    stages: spans.filter(span => stages.includes(span.name)).map(span =>
      ({ name: span.name, ms: span.duration[0] * 1000 + span.duration[1] / 1e6 })) }))
  for (const name of stages) {
    const span = spans.find(span => span.name === name)
    assert.ok(span, name)
    assert.ok(atSubmit.includes(name), name + " must finish before POST /turns")
    const parentSpanId: string = (name.startsWith("moyai.session.build_request.") ? requestSpan! : admissionSpan).spanContext().spanId
    assert.equal(span.parentSpanId, parentSpanId, name)
  }
  const { run: followUp } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Follow up", initiator: principal })
  warmFollowUp = followUp.id
  await execute(followUp.id)
  assert.equal((await store.getRun(followUp.id))?.status, "completed")
  const tools = (await store.listEvents(session.id)).filter(event =>
    event.runId === followUp.id && (event.kind === "tool_call" || event.kind === "tool_result"))
  assert.deepEqual(tools.map(({ kind, payload }) => [kind, payload.callId, payload.name, payload.isError]), [
    ["tool_call", "compact", "Compact conversation", undefined],
    ["tool_result", "compact", undefined, false],
  ])
  warmFollowUp = undefined
  const { run: reattach } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Resume", initiator: principal })
  await store.markSubmitted(reattach.id, "test-scope", false)
  reattachRun = reattach.id
  await execute(reattach.id)
  assert.equal((await store.getRun(reattach.id))?.status, "completed")
  assert.equal(submit.mock.callCount(), 3)
  assert.equal(workspaceContext.mock.callCount(), 2, "reattach must not build GitHub context")
  reattachRun = undefined

  const { run: fallback } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Fallback", initiator: principal })
  await store.markSubmitted(fallback.id, "test-scope", false)
  fallbackRun = fallback.id
  await execute(fallback.id)
  assert.equal((await store.getRun(fallback.id))?.status, "completed")
  assert.equal(submit.mock.callCount(), 5)

  // A scheduled wake answers nobody, so its closing report is not a first reply.
  const { run: wake } = await sessions.startTurn({
    sessionId: session.id, userId: session.userId, prompt: "Poll", followup: true, operationKey: wakePrefix + randomUUID(),
  })
  await execute(wake.id)
  assert.equal((await store.getRun(wake.id))?.status, "completed")

  for (const [id, mode] of [[run.id, "fresh"], [followUp.id, "fresh"], [reattach.id, "resumed"], [fallback.id, "fresh"]]) {
    const traced = exporter.getFinishedSpans().find(span => span.name === "moyai.session.run" && span.attributes["moyai.run_id"] === id)
    assert.equal(traced?.attributes["moyai.run.stream_mode"], mode)
    assert.equal(traced?.events.filter(event => event.name === "runner_first_output").length, mode === "fresh" ? 1 : 0)
    if (mode === "fresh") {
      assert.equal(traced?.attributes["moyai.runner.output.kind"], id === run.id ? "delta" : "tool_call")
      assert.ok(Number(traced?.attributes["moyai.run.runner_first_output_ms"]) >= 0)
      assert.equal(traced?.attributes["moyai.run.initiator_source"], "web")
      // First activity shares first_token_ms's clock. A tool-first turn has it without any reply text.
      const firstActivityMs = traced?.attributes["moyai.run.first_activity_ms"]
      assert.ok(typeof firstActivityMs === "number" && firstActivityMs >= 0)
      const firstTokenMs = traced?.attributes["moyai.run.first_token_ms"]
      if (id === followUp.id) assert.equal(firstTokenMs, undefined)
      else assert.ok(firstActivityMs <= Number(firstTokenMs))
    } else {
      assert.equal(traced?.attributes["moyai.run.first_activity_ms"], undefined)
    }
  }
  assert.equal(exporter.getFinishedSpans().find(span => span.name === "moyai.session.run"
    && span.attributes["moyai.run_id"] === wake.id)?.attributes["moyai.run.first_activity_ms"], undefined)
  for (const [id, count] of [[run.id, 1], [followUp.id, 0], [reattach.id, 0], [fallback.id, 1], [wake.id, 0]] as const) {
    const firstTokenTimes: number[] = []
    for (const name of ["moyai.session.run", "moyai.sandbox.turn"]) {
      const span = exporter.getFinishedSpans().find(span => span.name === name && span.attributes["moyai.run_id"] === id)
      assert.ok(span, name)
      assert.equal(span.events.filter(event => event.name === "first_token").length, count, `${name} first_token count for ${id}`)
      const firstTokenMs = span.attributes["moyai.run.first_token_ms"]
      const stages = ["pre_admission", "admission", "runner_transport", "runner_preparation", "harness_setup",
        "model_stream_active", "harness_prompt_other", "runner_unresolved"].map(stage => span.attributes[`moyai.run.ttfr.${stage}_ms`])
      if (count) {
        assert.ok(typeof firstTokenMs === "number" && firstTokenMs >= 0)
        assert.ok(stages.every(stage => typeof stage === "number" && stage >= 0), "missing TTFR stages")
        assert.equal(stages.reduce<number>((sum, stage) => sum + Number(stage), 0), firstTokenMs)
        assert.deepEqual(stages.slice(3, 7), id === run.id ? [1, 2, 2, 1] : [0, 0, 0, 0])
        if (id === run.id) assert.equal(stages[7], 0)
        else assert.equal(stages[2], 0, "legacy runner has no phase timings")
        firstTokenTimes.push(firstTokenMs)
      } else {
        assert.equal(firstTokenMs, undefined)
        assert.deepEqual(stages, Array(8).fill(undefined))
      }
      if (id === fallback.id) {
        assert.deepEqual(span.events.filter(event => event.name === "runner_first_output" || event.name === "first_token")
          .map(event => event.name), ["runner_first_output", "first_token"])
      }
    }
    assert.equal(firstTokenTimes[0], firstTokenTimes[1])
  }
  const { resourceMetrics } = await reader.collect()
  const instruments = resourceMetrics.scopeMetrics.flatMap(scope => scope.metrics)
  for (const [name, mode, count] of [
    ["moyai.run.time_to_first_output_ms", "fresh", 2],
    ["moyai.run.resumed_time_to_first_output_ms", "resumed", 1],
  ] as const) {
    const instrument = instruments.find(metric => metric.descriptor.name === name)
    assert.equal(instrument?.descriptor.unit, "ms")
    assert.deepEqual(instrument?.dataPoints.map(point => ({
      mode: point.attributes.stream_mode,
      count: typeof point.value === "object" && "count" in point.value ? point.value.count : undefined,
    })), [{ mode, count }])
  }
  fallbackRun = undefined
  unobservedModel = true
  const { run: bypass } = await sessions.startTurn({
    sessionId: session.id, userId: session.userId, prompt: "Bypass relay", initiator: principal,
  })
  await execute(bypass.id)
  for (const name of ["moyai.session.run", "moyai.sandbox.turn"]) {
    const span = exporter.getFinishedSpans().find(span => span.name === name && span.attributes["moyai.run_id"] === bypass.id)
    assert.ok(span, name)
    const attributes = span.attributes
    assert.equal(attributes["moyai.run.ttfr.harness_prompt_unobserved_ms"], 3)
    assert.equal(attributes["moyai.run.ttfr.model_stream_active_ms"], undefined)
    assert.equal(attributes["moyai.run.ttfr.harness_prompt_other_ms"], undefined)
    const stages = Object.entries(attributes).filter(([key]) => key.startsWith("moyai.run.ttfr."))
    assert.equal(stages.reduce((sum, [, value]) => sum + Number(value), 0), attributes["moyai.run.first_token_ms"])
  }
  unobservedModel = false

  // A turn that streams only blank text showed nobody anything, so it is neither
  // a first reply nor first activity. Blank text ahead of the answer does not
  // start the clock early, and the runner's phase timings still apply.
  // An entity split across deltas is not visible until it turns out to be more than blank.
  // A reply that ends on an unfinished entity is visible text, counted when the reply ends.
  for (const [texts, replied] of [
    [["\n\n"], false], [["&nb", "sp;"], false], [["\n\n", "Answer"], true], [["&nb", "sp;", "Answer"], true],
    [["&copy"], true],
  ] as const) {
    deltas = [...texts]
    const { run: turn } = await sessions.startTurn({
      sessionId: session.id, userId: session.userId, prompt: "Blank", initiator: principal,
    })
    await execute(turn.id)
    assert.equal((await store.getRun(turn.id))?.status, "completed")
    for (const name of ["moyai.session.run", "moyai.sandbox.turn"]) {
      const span = exporter.getFinishedSpans().find(span => span.name === name && span.attributes["moyai.run_id"] === turn.id)
      assert.ok(span, name)
      assert.equal(span.events.filter(event => event.name === "first_token").length, replied ? 1 : 0, name)
      assert.equal(typeof span.attributes["moyai.run.first_token_ms"], replied ? "number" : "undefined", name)
      assert.equal(typeof span.attributes["moyai.run.first_activity_ms"], replied ? "number" : "undefined", name)
      if (replied) {
        assert.deepEqual(["runner_preparation", "harness_setup", "model_stream_active", "harness_prompt_other"]
          .map(stage => span.attributes[`moyai.run.ttfr.${stage}_ms`]), [1, 2, 2, 1])
        // The wait between the blank lead and the answer is harness time, not transport.
        assert.ok(Number(span.attributes["moyai.run.ttfr.harness_prompt_unobserved_ms"]) >= 20 * (texts.length - 1), name)
        const stages = Object.entries(span.attributes).filter(([key]) => key.startsWith("moyai.run.ttfr."))
        assert.equal(stages.reduce((sum, [, value]) => sum + Number(value), 0), span.attributes["moyai.run.first_token_ms"])
      }
    }
  }
  deltas = undefined
})

// A worker handoff must not silence the tool-first fallback: the replacement
// resumes the stream from the committed cursor, so committed events prove what
// the user already saw and the replay covers everything after it.
it("a resumed silent tool-first turn still gets the server fallback notice", { skip: !databaseUrl }, async t => {
  const store = new PostgresStore(databaseUrl!)
  await store.init()
  const config = loadConfig({ DATABASE_URL: databaseUrl, MOYAI_TEMPORAL_ENABLED: "true" })
  const saved = { ...toolFirstProgress }
  Object.assign(toolFirstProgress, { deadlineMs: 50, serverGraceMs: 25 })
  t.after(() => { Object.assign(toolFirstProgress, saved) })
  const endpoint = "http://runner.test"
  const sandboxes: SandboxProvider = {
    allocate: async () => ({ sandboxId: "resumed-sandbox", endpoint, fromWarmPool: false, profile: "portable" }),
    release: async () => {},
    renew: async () => {},
    checkActivity: async () => ({ activeTurns: 0, backgroundProcesses: 0, canRelease: true,
      writerEpoch: 0, sessionId: null, turnAdmissionScope: "test-scope" }),
    status: () => ({ provider: "opensandbox", profile: "portable", warmAvailable: 1, boundActive: 0, totalCapacity: 1 }),
    close: async () => {},
  }
  const gateway = new LiteLLMGateway(config)
  t.mock.method(gateway, "directModelMetadata", async () => undefined)
  const sessions = new SessionOrchestrator(config, store, sandboxes, {} as never, gateway)
  const session = await sessions.createSession({ userId: "resumed-tool-first-test" })
  t.after(async () => { await store.deleteSession(session.id); await store.close() })
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  // Journaled events the runner replays in one burst when the stream attaches.
  let backlog: object[] = []
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    if ((options?.method ?? "GET") === "GET") {
      assert.match(url, /\/events\?/)
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        stream = controller
        if (backlog.length) controller.enqueue(Buffer.from(backlog.map(event => JSON.stringify(event) + "\n").join("")))
      } }))
    }
    assert.equal(url, endpoint + "/turns")
    return new Response([{ type: "delta", text: "Bound." }, { type: "complete", text: "Bound." }]
      .map(event => JSON.stringify(event) + "\n").join(""))
  })
  const execute = (runId: string) => sessions.recoverTurn({ id: runId, runId, sessionId: session.id, kind: "turn" }, new AbortController().signal)
  const principal = { source: "web" as const, userId: session.userId }
  const waits = async (runId: string) => (await store.listEvents(session.id)).filter(event =>
    event.runId === runId && event.kind === "status" && event.payload.code === "long_wait")
  const emit = (event: object) => stream!.enqueue(Buffer.from(JSON.stringify(event) + "\n"))
  // Bind the session to a sandbox with a fresh turn first.
  const { run: bind } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Bind", initiator: principal })
  await execute(bind.id)
  assert.equal((await store.getRun(bind.id))?.status, "completed")

  // A handoff mid-turn: the replacement worker resumes the stream and replays a
  // silent tool-first turn. The fallback notice must still fire.
  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Resume", initiator: principal })
  await store.markSubmitted(run.id, "test-scope", false)
  const executing = execute(run.id)
  for (let i = 0; !stream && i < 200; i++) await delay(5)
  emit({ type: "tool_call", callId: "run", name: "Bash", input: {} })
  for (let i = 0; !(await waits(run.id)).length && i < 200; i++) await delay(5)
  assert.deepEqual((await waits(run.id)).map(event => event.payload.message), ["I’m running a command."])
  emit({ type: "delta", text: "Done." })
  emit({ type: "complete", text: "Done." })
  stream!.close()
  await executing
  assert.equal((await store.getRun(run.id))?.status, "completed")

  // Visible output committed before the handoff proves the user already saw
  // text: the resumed worker must stand the fallback down.
  stream = undefined
  const { run: spoke } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Spoke", initiator: principal })
  await store.appendEvent(session.id, spoke.id, "assistant_delta", { text: "Checking the repo." })
  await store.markSubmitted(spoke.id, "test-scope", false)
  const resuming = execute(spoke.id)
  for (let i = 0; !stream && i < 200; i++) await delay(5)
  emit({ type: "tool_call", callId: "run", name: "Bash", input: {} })
  await delay(200)
  assert.deepEqual(await waits(spoke.id), [], "committed visible text must suppress the fallback notice")
  emit({ type: "complete", text: "Done." })
  stream!.close()
  await resuming
  assert.equal((await store.getRun(spoke.id))?.status, "completed")

  // The previous worker committed the tool call before the handoff, so the
  // replay after the cursor never repeats it. The notice is restored from the
  // committed event while the tool keeps running silently.
  stream = undefined
  const { run: committed } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Committed", initiator: principal })
  await store.appendEvent(session.id, committed.id, "tool_call", { callId: "edit", name: "Edit", input: {} })
  await store.markSubmitted(committed.id, "test-scope", false)
  const restoring = execute(committed.id)
  for (let i = 0; !(await waits(committed.id)).length && i < 200; i++) await delay(5)
  assert.deepEqual((await waits(committed.id)).map(event => event.payload.message), ["I’m editing files."])
  emit({ type: "complete", text: "Done." })
  stream!.close()
  await restoring
  assert.equal((await store.getRun(committed.id))?.status, "completed")

  // A replay backlog that takes longer to commit than the grace ends in
  // visible text the runner already produced: the notice must wait for it.
  stream = undefined
  backlog = [
    ...Array.from({ length: 150 }, (_, index) => ({ type: "thought_delta", text: `step ${index}` })),
    { type: "delta", text: "Done." },
  ]
  const { run: replayed } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Replayed", initiator: principal })
  await store.appendEvent(session.id, replayed.id, "tool_call", { callId: "run", name: "Bash", input: {} })
  await store.markSubmitted(replayed.id, "test-scope", false)
  const replaying = execute(replayed.id)
  for (let i = 0; !(await store.listEvents(session.id)).some(event => event.runId === replayed.id && event.kind === "assistant_delta") && i < 400; i++) await delay(5)
  await delay(200)
  assert.deepEqual(await waits(replayed.id), [], "replayed visible text must suppress the fallback notice")
  emit({ type: "complete", text: "Done." })
  stream!.close()
  await replaying
  assert.equal((await store.getRun(replayed.id))?.status, "completed")
})

// Regression: a warm sandbox with an orphaned active run must be rejected at attach
// time (not passed to executeRun where it would loop forever under Temporal retries).
it("rejects an admission-unready warm sandbox and falls back to a fresh one", { skip: !databaseUrl }, async t => {
  const store = new PostgresStore(databaseUrl!)
  t.after(() => store.close())
  await store.init()
  const slots = new LocalWarmSlots()
  const config = {
    ...loadConfig({
      DATABASE_URL: databaseUrl,
      MOYAI_TEMPORAL_ENABLED: "true",
      OPENSANDBOX_DOMAIN: "opensandbox.test",
    }),
    openSandboxWarmPoolMin: 1,
    openSandboxWarmPoolMax: 1,
  }
  const provider = new OpenSandboxProvider(config, async () => 0, slots)
  t.after(() => provider.close())
  const sessions = new SessionOrchestrator(config, store, provider, {} as never, new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: "warm-attach-test" })
  t.after(async () => {
    const cleanup = new PostgresStore(databaseUrl!)
    try { await cleanup.deleteSession(session.id) } finally { await cleanup.close() }
  })

  const blueprint = DEFAULT_BLUEPRINTS[0]
  const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
  t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
  let warmCreates = 0
  let creates = 0
  const sandbox = (id: string) => ({
    id,
    close: async () => {},
    getEndpoint: async () => ({ endpoint: `http://${id}.test` }),
  }) as unknown as Sandbox
  t.mock.method(Sandbox, "create", async (options: Parameters<typeof Sandbox.create>[0]) => {
    if (options.timeoutSeconds === blueprint.idleTimeoutSeconds) return sandbox(`warm-${++warmCreates}`)
    creates++
    return sandbox("fresh-sandbox")
  })
  t.mock.method(Sandbox, "connect", async ({ sandboxId }: { sandboxId: string }) => sandbox(sandboxId))
  t.mock.method(SandboxManager.prototype, "getSandboxInfo",
    async (id: string) => ({ id, status: { state: "Running" } }) as unknown as SandboxInfo)
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    if (url.endsWith("/health")) return new Response(null)
    // Stale warm sandbox: reports an orphaned active turn for a different session.
    if (url === "http://warm-1.test/activity") {
      return Response.json({
        activeTurns: 1, backgroundProcesses: 0, canRelease: false,
        writerEpoch: 3, sessionId: "some-other-session",
        reason: "Active work in progress (1 turns, 0 background processes)",
      })
    }
    if (url === "http://fresh-sandbox.test/activity") return Response.json({
      activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 0, sessionId: null,
      sandboxId: "fresh-sandbox", turnAdmissionScope: "fresh-scope",
    })
    if (url === "http://fresh-sandbox.test/turns") {
      assert.equal(options?.method, "POST")
      return new Response(JSON.stringify({ type: "complete", text: "Fresh sandbox worked" }) + "\n")
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })

  provider.warmup(blueprint)
  const deadline = Date.now() + 500
  while ((await provider.status()).warmAvailable < 1 && Date.now() < deadline) await delay(5)
  assert.equal((await provider.status()).warmAvailable, 1)

  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Test" })
  const command = { id: run.id, runId: run.id, sessionId: session.id, kind: "turn" as const }
  await sessions.recoverTurn(command, new AbortController().signal)

  const completed = await store.getRun(run.id)
  assert.equal(completed?.status, "completed", completed?.error ?? "run not completed")
  assert.equal(completed.sandboxId, "fresh-sandbox",
    "should have fallen back to a fresh sandbox, not the stale warm one")
  // The stale warm sandbox must be killed during the failed attach.
  assert.ok(
    kill.mock.calls.some(c => c.arguments[0] === "warm-1"),
    "stale warm sandbox should be killed on admission failure",
  )
  assert.equal(creates, 1, "exactly one fresh sandbox should be created")
})

// Regression: when the runner is busy because it is owned by a foreign session, the
// recovery activity must fail the run immediately rather than retrying until the 24h
// heartbeat deadline (as seen in trace 6ac90fa4e93c82f15336b9a14a3327e0 / 34c4d3c...).
for (const [description, sameSession] of [
  ["fails fast when the runner reports a foreign session on the activity probe", false],
  ["retries when the runner reports active work for the same session", true],
] as const) it(description, { skip: !databaseUrl }, async t => {
  const store = new PostgresStore(databaseUrl!)
  t.after(() => store.close())
  await store.init()
  const config = {
    ...loadConfig({
      DATABASE_URL: databaseUrl,
      MOYAI_TEMPORAL_ENABLED: "true",
      OPENSANDBOX_DOMAIN: "opensandbox.test",
    }),
    openSandboxWarmPoolMin: 0,
    openSandboxWarmPoolMax: 0,
  }
  const provider = new OpenSandboxProvider(config)
  t.after(() => provider.close())
  const sessions = new SessionOrchestrator(config, store, provider, {} as never, new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: "foreign-session-test" })
  t.after(async () => {
    const cleanup = new PostgresStore(databaseUrl!)
    try { await cleanup.deleteSession(session.id) } finally { await cleanup.close() }
  })

  let activityCalls = 0
  t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
  t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
  t.mock.method(Sandbox, "create", async () => ({
    id: "bound-sandbox",
    close: async () => {},
    getEndpoint: async () => ({ endpoint: "http://runner.test" }),
  } as unknown as Sandbox))
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "http://runner.test/health") return new Response(null)
    if (url === "http://runner.test/activity") {
      activityCalls++
      return Response.json({
        activeTurns: 1, backgroundProcesses: 0, canRelease: false,
        writerEpoch: 1, sessionId: sameSession ? session.id : "foreign-session-id",
        sandboxId: "bound-sandbox", turnAdmissionScope: "bound-scope",
        reason: "Active work in progress (1 turns, 0 background processes)",
      })
    }
    throw new Error(`Unexpected fetch to ${url} — should not reach /turns on a foreign runner`)
  })

  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Test" })
  const command = { id: run.id, runId: run.id, sessionId: session.id, kind: "turn" as const }

  const recovery = sessions.recoverTurn(command, new AbortController().signal)
  if (sameSession) {
    await assert.rejects(recovery, /Active work in progress/)
    assert.equal((await store.getRun(run.id))?.finishedAt, null)
  } else {
    await recovery
    const failed = await store.getRun(run.id)
    assert.equal(failed?.status, "failed", "run should be marked failed on a foreign-session runner")
    assert.match(failed?.error ?? "", /no prompt was submitted/i)
  }
  assert.equal(activityCalls, sameSession ? 1 : 2, "should try at most one replacement")
})

for (const [description, checkpointNativeSessionId] of [
  ["clears the native session when an interrupted turn loses its sandbox even with a checkpoint", null],
  ["restores the checkpoint's native session when an interrupted turn loses its sandbox", "captured-native-session"],
] as const) it(description, { skip: !databaseUrl }, async t => {
  const store = new PostgresStore(databaseUrl!)
  t.after(() => store.close())
  await store.init()
  const config = {
    ...loadConfig({
      DATABASE_URL: databaseUrl,
      MOYAI_TEMPORAL_ENABLED: "true",
      OPENSANDBOX_DOMAIN: "opensandbox.test",
    }),
    openSandboxWarmPoolMin: 0,
    openSandboxWarmPoolMax: 0,
  }
  const provider = new OpenSandboxProvider(config)
  t.after(() => provider.close())
  const sessions = new SessionOrchestrator(config, store, provider, {} as never, new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: "allocation-test" })
  t.after(async () => {
    const cleanup = new PostgresStore(databaseUrl!)
    try { await cleanup.deleteSession(session.id) } finally { await cleanup.close() }
  })
  const binding = { sandboxId: "reclaimed-sandbox", writerEpoch: 1 }
  await store.updateSession(session.id, {
    ...binding,
    sandboxEndpoint: "http://runner.test",
    nativeSessionId: "created-after-checkpoint",
    latestCheckpointKey: "previous-checkpoint",
    checkpointNativeSessionId,
  })
  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Run a turn" })
  await store.updateRun(run.id, binding)
  await store.markSubmitted(run.id, null, false)
  t.mock.method(provider, "connect", async () => {
    throw new SandboxApiException({ statusCode: 404 })
  })

  await sessions.failInterruptedTurn({ id: run.id, runId: run.id, sessionId: session.id, kind: "turn" }, true)

  const current = await store.getSession(session.id)
  assert.equal(current?.sandboxId, null)
  assert.equal(current.sandboxEndpoint, null)
  assert.equal(current.nativeSessionId, checkpointNativeSessionId)
  assert.equal(current.latestCheckpointKey, "previous-checkpoint")
  assert.equal((await store.getRun(run.id))?.status, "failed")
})

for (const failure of ["create timeout", "endpoint failure"] as const) {
  it(`records a cancelled allocation's ${failure} and allows a new prompt`, { skip: !databaseUrl }, async t => {
    const store = new PostgresStore(databaseUrl!)
    t.after(() => store.close())
    await store.init()
    const config = {
      ...loadConfig({
        DATABASE_URL: databaseUrl,
        MOYAI_TEMPORAL_ENABLED: "true",
        OPENSANDBOX_DOMAIN: "opensandbox.test",
      }),
      openSandboxWarmPoolMin: 0,
      openSandboxWarmPoolMax: 0,
    }
    const provider = new OpenSandboxProvider(config)
    t.after(() => provider.close())
    const sessions = new SessionOrchestrator(config, store, provider, {} as never, new LiteLLMGateway(config))
    const session = await sessions.createSession({ userId: "allocation-test" })
    t.after(async () => {
      const cleanup = new PostgresStore(databaseUrl!)
      try { await cleanup.deleteSession(session.id) } finally { await cleanup.close() }
    })

    const cancel = new AbortController()
    const message = failure === "create timeout"
      ? "Redirect chain timed out (overallTimeoutMs=180000)" : "Runner endpoint unavailable"
    let creates = 0
    const create = t.mock.method(Sandbox, "create", async () => {
      const first = ++creates === 1
      if (first && failure === "create timeout") {
        cancel.abort()
        throw new Error(message)
      }
      return {
        id: first ? "failed-sandbox" : "retry-sandbox",
        close: async () => {},
        getEndpoint: async () => {
          if (first) {
            cancel.abort()
            throw new Error(message)
          }
          return { endpoint: "http://runner.test" }
        },
      } as unknown as Sandbox
    })
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
      if (url === "http://runner.test/health") return new Response(null)
      if (url === "http://runner.test/activity") {
        return Response.json({ canStartTurn: true, sandboxId: "retry-sandbox", sessionId: null, writerEpoch: 0,
          turnAdmissionScope: "runner-scope" })
      }
      assert.equal(url, "http://runner.test/turns")
      assert.equal(options?.method, "POST")
      return new Response(JSON.stringify({ type: "complete", text: "Retry worked" }) + "\n")
    })

    async function prompt(text: string) {
      const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: text })
      return { id: run.id, runId: run.id, sessionId: session.id, kind: "turn" as const }
    }
    const first = await prompt("First prompt")
    await sessions.recoverTurn(first, cancel.signal)
    assert.equal(cancel.signal.aborted, true)
    const failed = await store.getRun(first.runId)
    assert.equal(failed?.status, "failed")
    assert.equal(failed.error, message)
    assert.ok(failed.finishedAt)
    const errors = (await store.listEvents(session.id)).filter(event => event.runId === first.runId && event.kind === "error")
    assert.deepEqual(errors.map(event => event.payload), [{ message, status: "failed" }])
    assert.equal(await store.hasCommand(first), false)
    const current = await store.getSession(session.id)
    assert.equal(current?.status, "failed")
    assert.equal(current.sandboxId, null)
    assert.equal(current.sandboxEndpoint, null)
    assert.deepEqual(kill.mock.calls.map(call => call.arguments[0]), failure === "create timeout" ? [] : ["failed-sandbox"])

    const retry = await prompt("Next prompt")
    await sessions.recoverTurn(retry, new AbortController().signal)
    const completed = await store.getRun(retry.runId)
    assert.equal(completed?.status, "completed", completed?.error ?? undefined)
    assert.equal(completed.sandboxId, "retry-sandbox")
    assert.equal(create.mock.callCount(), 2)
    assert.equal(await store.hasCommand(retry), false)
  })
}

for (const failure of ["github", "github-rejection", "turn-rejection", "turn-disconnect", "pre-prompt-error", "cancel", "shutdown-delete-rejection", "delete-rejection", "fresh-prompt-disconnect", "setup-oom", "late-setup-oom"] as const) {
const setupOom = failure === "setup-oom" || failure === "late-setup-oom"
it(failure === "fresh-prompt-disconnect"
  ? "reattaches a fresh ACP fallback after prompt dispatch without deleting the turn"
  : failure === "setup-oom" ? "reports OOM when the submitted turn disconnects during prepared MCP setup"
  : failure === "late-setup-oom" ? "reports late OOM after prepared MCP cleanup fails"
  : failure === "shutdown-delete-rejection" ? "hands off a prepared MCP turn without interrupting runner admission"
  : `tears down prepared MCP on ${failure} after attaching before GitHub resolves`, { skip: !databaseUrl }, async t => {
  const store = new PostgresStore(databaseUrl!)
  t.after(() => store.close())
  await store.init()
  const config = loadConfig({ DATABASE_URL: databaseUrl, MOYAI_TEMPORAL_ENABLED: "true" })
  const endpoint = "http://runner.early-attach-test"
  let admissionScope = "test-attach-scope"
  let runner: ReturnType<typeof createRunnerApp> | undefined
  if (failure === "shutdown-delete-rejection") {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-attach-handoff-"))
    runner = createRunnerApp({ workspaceDir, computer: false })
    t.after(async () => {
      await runner?.close()
      await rm(workspaceDir, { recursive: true, force: true })
    })
    runner.addHook("preHandler", async request => {
      if (request.routeOptions.url !== "/turns") return
      const turn = request.body as RunnerTurnRequest
      turn.harness.command = "fixture-gateway-direct"
      turn.gatewayBaseUrl = `${endpoint}/v1`
    })
    admissionScope = (await runner.inject("/activity")).json().turnAdmissionScope
  }
  let released = false
  const diagnosedSandboxes: string[] = []
  let sandboxStatus = failure === "setup-oom" ? "OOMKilled" : "Running"
  const sandboxes: SandboxProvider = {
    allocate: async () => ({
      sandboxId: "early-attach-sandbox", endpoint, fromWarmPool: false, profile: "portable",
    }),
    release: async () => { released = true },
    diagnoseFailure: async sandboxId => {
      diagnosedSandboxes.push(sandboxId)
      return sandboxStatus === "OOMKilled" ? { kind: "oom", memoryLimit: "1Gi" } : undefined
    },
    checkActivity: async () => ({
      activeTurns: 0, backgroundProcesses: 0, canRelease: true,
      writerEpoch: 0, sessionId: null, turnAdmissionScope: admissionScope,
      supportsPreparedMcpAttach: true,
    }),
    status: () => ({ provider: "opensandbox", profile: "portable", warmAvailable: 0, boundActive: 0, totalCapacity: 1 }),
    close: async () => {},
  }
  const github = new GitHubAccess(config)
  const githubGate = deferred<void>()
  const githubStarted = deferred<void>()
  t.mock.method(github, "workspaceContext", async () => {
    githubStarted.resolve()
    await githubGate.promise
    if (failure === "github") throw new Error("GitHub unavailable")
    if (failure === "github-rejection") throw new GitHubAccessError("Repository access revoked", 403)
    return { promptPrefix: "", workspaceFiles: {}, env: {} }
  })
  const gateway = new LiteLLMGateway(config)
  t.mock.method(gateway, "directModelMetadata", async () => undefined)
  const slackToken = randomUUID()
  const workspaceTools: WorkspaceTools = async () => ({ slackToken, instructions: "" })
  const sessions = new SessionOrchestrator(config, store, sandboxes, {} as never, gateway, github, workspaceTools)
  const session = await sessions.createSession({ userId: `early-attach-${failure}` })
  t.after(async () => {
    const cleanup = new PostgresStore(databaseUrl!)
    try { await cleanup.deleteSession(session.id) } finally { await cleanup.close() }
  })
  let earlyAttachCalled = false
  let earlyAttachCancelCalled = false
  let turnSubmitted = false
  let reattachedAfter: string | null = null
  const earlyAttachGate = deferred<void>()
  const deleteStarted = deferred<void>()
  const allowDelete = deferred<void>()
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    const u = new URL(url)
    if (u.host === new URL(endpoint).host) {
      if (u.pathname === "/acp/prepared-mcp-attach") {
        const method = (options?.method ?? "POST").toUpperCase()
        if (method === "POST") {
          const body = JSON.parse(String(options?.body))
          assert.equal(body.slackToken, slackToken)
          assert.equal(body.admissionScope, admissionScope, "POST must carry the admissionScope from checkActivity")
          earlyAttachCalled = true
          earlyAttachGate.resolve()
          if (failure === "fresh-prompt-disconnect") return Response.json({ attached: false, servers: [] })
          return Response.json({ attached: true, servers: ["gateway-mcp", "slack-mcp"] })
        }
        if (method === "DELETE") {
          earlyAttachCancelCalled = true
          deleteStarted.resolve()
          await allowDelete.promise
          if (runner) {
            await runner.inject({ method: "DELETE", url: u.pathname, headers: Object.fromEntries(new Headers(options?.headers)),
              payload: String(options?.body) })
            return new Response(null, { status: 503 })
          }
          if (failure === "delete-rejection") return new Response(null, { status: 503 })
          if (setupOom) throw new TypeError("Disconnected")
          return Response.json({ disposed: true })
        }
      }
      if (u.pathname === "/turns") {
        turnSubmitted = true
        if (runner) {
          const response = await runner.inject({ method: "POST", url: u.pathname,
            headers: Object.fromEntries(new Headers(options?.headers)), payload: String(options?.body) })
          return new Response(response.body, { status: response.statusCode, headers: response.headers as Record<string, string> })
        }
        if (failure === "turn-disconnect" || setupOom) throw new TypeError("Disconnected")
        if (failure === "pre-prompt-error") return new Response(JSON.stringify({ type: "error", message: "ACP setup failed" }) + "\n")
        if (failure === "fresh-prompt-disconnect") return new Response(JSON.stringify({ type: "prepared_mcp_prompt" }) + "\n")
        return new Response(null, { status: 403 })
      }
      if (failure === "fresh-prompt-disconnect" && u.pathname === `/turns/${run.id}/events`) {
        reattachedAfter = u.searchParams.get("after")
        return new Response(JSON.stringify({ type: "complete", text: "Recovered" }) + "\n")
      }
      if (runner && u.pathname === "/v1/chat/completions") {
        return new Response('data: {"choices":[{"delta":{"content":"Recovered"}}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } })
      }
    }
    return Response.json({})
  })
  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Test",
    initiator: { source: "web", userId: session.userId } })
  const cancelled = new AbortController()
  const command = { id: run.id, runId: run.id, sessionId: session.id, kind: "turn" } as const
  const executing = sessions.recoverTurn(command, cancelled.signal)
  void executing.catch(() => {})
  const bounded = (gate: Promise<void>, name: string) => Promise.race([
    gate,
    delay(3_000, undefined, { ref: false }).then(() => { throw new Error(`${name} did not arrive`) }),
  ])
  t.after(() => { githubGate.resolve(); allowDelete.resolve() })
  await githubStarted.promise
  await bounded(earlyAttachGate.promise, "early attach POST")
  assert.ok(earlyAttachCalled, "POST /acp/prepared-mcp-attach must fire before GitHub unblocks")
  if (failure === "shutdown-delete-rejection") {
    const shutdown = new Error("WORKER_SHUTDOWN")
    cancelled.abort(shutdown)
    githubGate.resolve()
    allowDelete.resolve()
    await assert.rejects(executing, error => error === shutdown)
    assert.equal(turnSubmitted, false)
    const pending = await store.getRun(run.id)
    assert.equal(pending?.status, "running")
    assert.equal(pending?.finishedAt, null)
    assert.equal(pending?.error, null)
    assert.equal(await store.hasCommand(command), true)
    await sessions.recoverTurn(command, new AbortController().signal)
    assert.equal((await store.getRun(run.id))?.status, "completed")
    assert.equal(await store.hasCommand(command), false)
    assert.equal(earlyAttachCancelCalled, false)
    return
  }
  if (failure === "cancel") cancelled.abort(new Error("cancelled"))
  else githubGate.resolve()
  if (setupOom) {
    if (failure === "late-setup-oom") {
      await bounded(deleteStarted.promise, "cleanup DELETE")
      assert.deepEqual(diagnosedSandboxes, ["early-attach-sandbox"])
      sandboxStatus = "OOMKilled"
    }
    allowDelete.resolve()
    await executing
    const completed = await store.getRun(run.id)
    assert.equal(completed?.status, "failed")
    assert.match(completed?.error ?? "", /sandbox ran out of memory \(1Gi limit\)/i)
    assert.equal(diagnosedSandboxes.at(-1), "early-attach-sandbox")
    assert.ok(turnSubmitted)
    assert.equal(earlyAttachCancelCalled, failure === "late-setup-oom")
    assert.equal((await store.getSession(session.id))?.sandboxId, null)
    assert.ok(released)
    return
  }
  if (failure === "fresh-prompt-disconnect") {
    await assert.rejects(executing, RunnerDisconnected)
    assert.ok(turnSubmitted)
    assert.equal(earlyAttachCancelCalled, false)
    assert.equal((await store.getRun(run.id))?.status, "running")
    await sessions.recoverTurn(command, cancelled.signal)
    assert.equal(reattachedAfter, "1", "the reattachment cursor must skip the consumed prompt marker")
    assert.equal(earlyAttachCancelCalled, false)
    assert.equal((await store.getRun(run.id))?.status, "completed")
    return
  }
  await bounded(deleteStarted.promise, "cleanup DELETE")
  assert.equal((await store.getRun(run.id))?.status, "running", "turn must not finish before DELETE acknowledges")
  if (failure === "cancel") githubGate.resolve()
  allowDelete.resolve()
  if (failure === "cancel") await assert.rejects(executing, /cancelled/)
  else await executing
  assert.ok(earlyAttachCancelCalled)
  assert.equal(turnSubmitted, !["github", "github-rejection", "cancel"].includes(failure))
  const completed = await store.getRun(run.id)
  if (failure !== "cancel") assert.equal(completed?.status, "failed")
  if (failure === "delete-rejection") {
    assert.match(completed?.error ?? "", /Could not discard prepared MCP session/)
    assert.equal((await store.getSession(session.id))?.sandboxId, null)
  }
  if (failure !== "delete-rejection") assert.equal(released, false)
})
}

// A bot session runs the same gateway MCP handshake as any other first turn, so it
// must start that handshake before the turn is submitted. With an empty tool
// selection the turn carries no gateway MCP token, and the early attach must match.
for (const noMcpTools of [false, true]) it(noMcpTools
  ? "leaves the gateway out of a bot session's early MCP attach when the bot selects no MCP tools"
  : "attaches prepared MCP early for a bot session", { skip: !databaseUrl }, async t => {
  const store = new PostgresStore(databaseUrl!)
  t.after(() => store.close())
  await store.init()
  const config = loadConfig({ DATABASE_URL: databaseUrl, MOYAI_TEMPORAL_ENABLED: "true" })
  const endpoint = "http://runner.bot-early-attach-test"
  const admissionScope = "bot-attach-scope"
  const sandboxes: SandboxProvider = {
    allocate: async () => ({ sandboxId: "bot-early-attach-sandbox", endpoint, fromWarmPool: false, profile: "portable" }),
    release: async () => {},
    checkActivity: async () => ({
      activeTurns: 0, backgroundProcesses: 0, canRelease: true,
      writerEpoch: 0, sessionId: null, turnAdmissionScope: admissionScope,
      supportsPreparedMcpAttach: true,
    }),
    status: () => ({ provider: "opensandbox", profile: "portable", warmAvailable: 0, boundActive: 0, totalCapacity: 1 }),
    close: async () => {},
  }
  const github = new GitHubAccess(config)
  const githubGate = deferred<void>()
  t.mock.method(github, "workspaceContext", async () => {
    await githubGate.promise
    throw new Error("GitHub unavailable")
  })
  const gateway = new LiteLLMGateway(config)
  t.mock.method(gateway, "directModelMetadata", async () => undefined)
  const slackToken = randomUUID()
  const gatewayMcpToken = randomUUID()
  const workspaceTools: WorkspaceTools = async () => (noMcpTools ? { slackToken, instructions: "" } : undefined)
  const sessions = new SessionOrchestrator(config, store, sandboxes, {} as never, gateway, github, workspaceTools)
  const forTurn = sessions.credentials.gateway.forTurn.bind(sessions.credentials.gateway)
  t.mock.method(sessions.credentials.gateway, "forTurn", async (...args: Parameters<typeof forTurn>) =>
    ({ ...await forTurn(...args), gatewayMcpToken }))
  const ownerId = `bot-early-attach-${randomUUID()}`
  const botId = `bot-${randomUUID()}`
  const now = new Date().toISOString()
  await botStore(store).upsertBot(BotSchema.parse({
    id: botId, name: botId, ownerId, visibility: "organization", createdAt: now, updatedAt: now,
    ...(noMcpTools && { mcpAccess: [] }),
  }))
  const session = await sessions.createSession({ userId: ownerId, botId })
  t.after(async () => {
    const cleanup = new PostgresStore(databaseUrl!)
    try {
      await cleanup.deleteSession(session.id)
      await botStore(cleanup).deleteBot(botId)
    } finally { await cleanup.close() }
  })
  assert.equal((await store.getSession(session.id))?.botId, botId)
  const attached = deferred<Record<string, unknown>>()
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    const u = new URL(url)
    if (u.host === new URL(endpoint).host && u.pathname === "/acp/prepared-mcp-attach") {
      if ((options?.method ?? "POST").toUpperCase() === "DELETE") return Response.json({ disposed: true })
      attached.resolve(JSON.parse(String(options?.body)))
      return Response.json({ attached: true, servers: ["litellm"] })
    }
    return Response.json({})
  })
  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Test",
    initiator: { source: "web", userId: session.userId } })
  const executing = sessions.recoverTurn({ id: run.id, runId: run.id, sessionId: session.id, kind: "turn" }, new AbortController().signal)
  void executing.catch(() => {})
  t.after(() => githubGate.resolve())
  const body = await Promise.race([
    attached.promise,
    delay(3_000, undefined, { ref: false }).then(() => { throw new Error("early attach POST did not arrive") }),
  ])
  assert.equal(body.runId, run.id)
  assert.equal(body.admissionScope, admissionScope)
  assert.equal(body.gatewayMcpToken, noMcpTools ? undefined : gatewayMcpToken)
  assert.equal(body.slackToken, noMcpTools ? slackToken : undefined)
  githubGate.resolve()
  await executing
  assert.equal((await store.getRun(run.id))?.status, "failed")
})

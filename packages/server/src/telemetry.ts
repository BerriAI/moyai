import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { IncomingHttpHeaders } from "node:http"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import {
  context,
  defaultTextMapGetter,
  defaultTextMapSetter,
  isSpanContextValid,
  metrics,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Meter,
  type MeterProvider,
  type Span,
  type Tracer,
} from "@opentelemetry/api"
import { W3CTraceContextPropagator } from "@opentelemetry/core"
import { NodeSDK } from "@opentelemetry/sdk-node"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http"
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics"
import { Resource } from "@opentelemetry/resources"
import { ATTR_SERVICE_INSTANCE_ID, ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions"
import type { AppConfig } from "./config.js"
import type { Run } from "@moyai/shared"
import type { Store } from "./db/store.js"

const w3cPropagator = new W3CTraceContextPropagator()
const serviceInstanceId = randomUUID()

let serviceVersion: string | undefined

export function getServiceVersion(): string {
  const release = process.env.MOYAI_RELEASE?.trim()
  if (release) return release
  if (!serviceVersion) {
    try {
      serviceVersion = String(JSON.parse(
        readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8"),
      ).version)
    } catch {
      serviceVersion = "unknown"
    }
  }
  return serviceVersion
}

let sdk: NodeSDK | null = null

export function initTelemetry(config: AppConfig): void {
  if (sdk || !config.otelEndpoint) return
  let base = config.otelEndpoint.trim()
  while (base.endsWith("/")) base = base.slice(0, -1)
  sdk = new NodeSDK({
    resource: new Resource({
      [ATTR_SERVICE_INSTANCE_ID]: serviceInstanceId,
      [ATTR_SERVICE_NAME]: config.otelServiceName,
      [ATTR_SERVICE_VERSION]: getServiceVersion(),
    }),
    textMapPropagator: w3cPropagator,
    traceExporter: new OTLPTraceExporter({ url: `${base}/v1/traces` }),
    metricReader: new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({ url: `${base}/v1/metrics` }),
      exportIntervalMillis: 15_000,
    }),
  })
  sdk.start()
}

export async function shutdownTelemetry(): Promise<void> {
  if (!sdk) return
  await sdk.shutdown()
  sdk = null
}

export function getTracer(): Tracer {
  return trace.getTracer("moyai-server", "2.0.0")
}

export function extractTraceContext(
  headers?: IncomingHttpHeaders | Record<string, string | string[] | undefined>,
  fallbackTraceparent?: string,
  fallbackTracestate?: string,
): Context {
  const carrier: Record<string, string> = {}
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      const lower = key.toLowerCase()
      if (lower !== "traceparent" && lower !== "tracestate") continue
      const str = Array.isArray(value) ? value[0] : value
      if (typeof str === "string" && str.trim()) {
        carrier[lower] = str.trim()
      }
    }
  }
  if (!carrier.traceparent && fallbackTraceparent) {
    carrier.traceparent = fallbackTraceparent
    if (!carrier.tracestate && fallbackTracestate) {
      carrier.tracestate = fallbackTracestate
    }
  }
  const extracted = w3cPropagator.extract(ROOT_CONTEXT, carrier, defaultTextMapGetter)
  const sc = trace.getSpanContext(extracted)
  return sc && isSpanContextValid(sc) ? extracted : ROOT_CONTEXT
}

export function injectTraceHeaders(
  target: Record<string, string> = {},
  ctx: Context = context.active(),
): Record<string, string> {
  const out = { ...target }
  const sc = trace.getSpanContext(ctx)
  if (sc && isSpanContextValid(sc)) {
    w3cPropagator.inject(ctx, out, defaultTextMapSetter)
  }
  return out
}

export function currentTraceparent(ctx: Context = context.active()): string | undefined {
  return injectTraceHeaders({}, ctx).traceparent
}

export function currentTracestate(ctx: Context = context.active()): string | undefined {
  return injectTraceHeaders({}, ctx).tracestate
}

export function observePostgresPool(
  pool: { totalCount: number; idleCount: number; waitingCount: number },
  name: "main" | "checkpoint",
): () => void {
  const { meter: poolMeter, connections, waiting } = getMoyaiMetrics().postgresPool
  const collect: Parameters<typeof poolMeter.addBatchObservableCallback>[0] = result => {
    result.observe(connections, pool.totalCount - pool.idleCount, { pool: name, state: "in_use" })
    result.observe(connections, pool.idleCount, { pool: name, state: "idle" })
    result.observe(waiting, pool.waitingCount, { pool: name })
  }
  const instruments = [connections, waiting]
  poolMeter.addBatchObservableCallback(collect, instruments)
  return () => poolMeter.removeBatchObservableCallback(collect, instruments)
}

function createMoyaiMetrics(meter: Meter) {
  const ttfr = { unit: "ms", advice: {
    explicitBucketBoundaries: [100, 250, 500, 1000, 2000, 4000, 6000, 8000, 10_000, 12_000, 15_000, 20_000, 30_000, 60_000, 120_000, 300_000],
  } }
  return {
    postgresPool: {
      meter,
      connections: meter.createObservableGauge("moyai.postgres.pool.connections", {
        description: "PostgreSQL connections currently in the pool",
      }),
      waiting: meter.createObservableGauge("moyai.postgres.pool.waiting", {
        description: "Requests currently queued for a PostgreSQL connection",
      }),
    },
    warmPoolHits: meter.createCounter("moyai.sandbox.warm_pool_hits", {
      description: "Number of sandbox allocations served from warm pool",
    }),
    warmPoolMisses: meter.createCounter("moyai.sandbox.warm_pool_misses", {
      description: "Number of sandbox allocations that missed warm pool",
    }),
    timeToFirstOutputMs: meter.createHistogram("moyai.run.time_to_first_output_ms", {
      description: "Latency from run start to first streamed token",
      unit: "ms",
    }),
    resumedTimeToFirstOutputMs: meter.createHistogram("moyai.run.resumed_time_to_first_output_ms", {
      description: "Latency from run recovery to first streamed delta on a reattached runner stream",
      unit: "ms",
    }),
    timeToModelFirstTokenMs: meter.createHistogram("moyai.run.time_to_model_first_token_ms", {
      description: "Latency from turn start to first model content observed at the gateway (first bytes for unclassified protocols)",
      ...ttfr,
    }),
    timeToRunnerFirstOutputMs: meter.createHistogram("moyai.run.time_to_runner_first_output_ms", {
      description: "Latency from turn start to first runner text, activity or reply received",
      ...ttfr,
    }),
    timeToFirstVisibleReplyMs: meter.createHistogram("moyai.run.time_to_first_visible_reply_ms", {
      description: "Latency from turn submission to first reply written to live Web SSE or confirmed by Slack (one sample per run; includes queue wait behind the session's previous turn)",
      ...ttfr,
    }),
    checkpointLatencyMs: meter.createHistogram("moyai.sandbox.checkpoint_latency_ms", {
      description: "Duration of workspace + harness state checkpointing",
      unit: "ms",
    }),
    runFailures: meter.createCounter("moyai.run.failures", {
      description: "Total failed runs",
    }),
    runOutcomes: meter.createCounter("moyai.run.outcomes", {
      description: "Finalized runs by outcome",
    }),
    checkpointsAbandoned: meter.createCounter("moyai.sandbox.checkpoints_abandoned", {
      description: "Sessions recovered after staying in checkpointing past the abandonment bound",
    }),
    acpSetupTimeouts: meter.createCounter("moyai.acp.setup_timeouts", {
      description: "Runs that failed because the ACP adapter timed out during setup",
    }),
  }
}

const metricsByProvider = new WeakMap<MeterProvider, ReturnType<typeof createMoyaiMetrics>>()

export function getMoyaiMetrics() {
  const provider = metrics.getMeterProvider()
  let instruments = metricsByProvider.get(provider)
  if (!instruments) {
    instruments = createMoyaiMetrics(provider.getMeter("moyai-server", "2.0.0"))
    metricsByProvider.set(provider, instruments)
  }
  return instruments
}

type TimingRun = Pick<Run, "id" | "sessionId" | "harnessId" | "startedAt" | "executingAt" | "initiatorSource" | "traceId">

export function recordRunTiming(
  store: Store, run: TimingRun, phase: "model" | "web" | "slack", kind: string, at: number,
  parentContext = context.active(),
): void {
  const elapsed = Math.max(0, at - Date.parse(run.startedAt))
  // startedAt is submission time: a turn queued behind the session's previous
  // turn accrues queue wait before it executes, which is not platform latency.
  const queueWait = run.executingAt ? Math.min(elapsed, Math.max(0, Date.parse(run.executingAt) - Date.parse(run.startedAt))) : undefined
  // A run mirrored to several surfaces (e.g. Slack thread + live web viewer)
  // still yields one visible-reply sample: whichever surface confirmed first.
  void store.claimRunTiming(run.id, phase === "model" ? "model" : "visible").then(claimed => {
    if (!claimed) return
    const attributes = { harness: run.harnessId, kind, ...(run.initiatorSource && { source: run.initiatorSource }) }
    const name = phase === "model" ? "model_first_token" : "first_visible_reply"
    const span = getTracer().startSpan(`moyai.run.${name}`, { startTime: at, attributes: {
      "moyai.session_id": run.sessionId,
      "moyai.run_id": run.id,
      "moyai.harness_id": run.harnessId,
      "moyai.run.trace_id": run.traceId ?? undefined,
      "moyai.run.initiator_source": run.initiatorSource,
      [`moyai.run.${name}_ms`]: elapsed,
      ...(queueWait !== undefined && {
        "moyai.run.queue_wait_ms": queueWait,
        [`moyai.run.${name}_executing_ms`]: elapsed - queueWait,
      }),
      ...(phase === "model" ? { "moyai.first_token.kind": kind } : { "moyai.reply.surface": phase, "moyai.reply.kind": kind }),
    } }, parentContext)
    span.addEvent(name, at)
    span.end(at)
    const instruments = getMoyaiMetrics()
    if (phase === "model") instruments.timeToModelFirstTokenMs.record(elapsed, attributes)
    else instruments.timeToFirstVisibleReplyMs.record(elapsed, { ...attributes, surface: phase })
  }).catch(() => {})
}

export interface WithSpanOptions {
  kind?: SpanKind
  parentContext?: Context
  earlyParent?: boolean
  recordSandboxTransportError?: boolean
  /** Names an expected refusal. The span keeps an unset status and records the reason instead of an error. */
  skipReason?: (error: unknown) => string | undefined
}

export function startEarlyParent(name: string, attributes: Attributes, parent: Context): Context {
  const start = getTracer().startSpan(`${name}.start`, { attributes }, parent)
  start.end()
  return trace.setSpan(parent, start)
}

const recordingSpans = new WeakMap<Span, Span>()
const sandboxTransportSpans = new WeakSet<Span>()
const pendingSandboxTransportErrorCodes = new WeakMap<Span, string>()

export function earlyParentContext(parent: Context, recording: Span): Context {
  const marker = trace.getSpan(parent)
  if (marker) recordingSpans.set(marker, recording)
  return parent
}

export function getActiveRecordingSpan(): Span | undefined {
  const active = trace.getActiveSpan()
  return active && (recordingSpans.get(active) ?? active)
}

const sandboxTransportErrorCodes = new Set([
  "ABORT_ERR", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH",
  "ENOTFOUND", "EPIPE", "ERR_TLS_CERT_ALTNAME_INVALID", "ETIMEDOUT",
  "UND_ERR_ABORTED", "UND_ERR_BODY_TIMEOUT", "UND_ERR_CLOSED", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET",
])

function sandboxTransportErrorCode(error: unknown): string | undefined {
  if (!(error instanceof TypeError) || (error.message !== "fetch failed" && error.message !== "terminated")) return

  let cause: unknown = error.cause
  for (let depth = 0; depth < 8 && cause !== null && typeof cause === "object"; depth++) {
    const code = "code" in cause ? cause.code : undefined
    if (typeof code === "string" && sandboxTransportErrorCodes.has(code)) return code
    cause = "cause" in cause ? cause.cause : undefined
  }
}

export function recordSandboxTransportError(error: unknown): void {
  const span = getActiveRecordingSpan()
  if (!span || !sandboxTransportSpans.has(span)) return
  const code = sandboxTransportErrorCode(error)
  if (code) pendingSandboxTransportErrorCodes.set(span, code)
}

export function clearSandboxTransportError(): void {
  const span = getActiveRecordingSpan()
  if (span) pendingSandboxTransportErrorCodes.delete(span)
}

export async function withSpan<T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span, traceparent: string) => Promise<T>,
  options: WithSpanOptions = {},
): Promise<T> {
  const tracer = getTracer()
  const incoming = options.parentContext ?? context.active()
  const parent = options.earlyParent ? startEarlyParent(name, attributes, incoming) : incoming
  const span = tracer.startSpan(name, { kind: options.kind ?? SpanKind.INTERNAL, attributes }, parent)
  if (options.recordSandboxTransportError) sandboxTransportSpans.add(span)
  return context.with(
    options.earlyParent ? earlyParentContext(parent, span) : trace.setSpan(parent, span),
    async () => {
      const traceparent = currentTraceparent(context.active()) ?? ""
      let statusExplicitlySet = false
      const originalSetStatus = span.setStatus.bind(span)
      span.setStatus = (status) => {
        statusExplicitlySet = true
        return originalSetStatus(status)
      }
      try {
        const result = await fn(span, traceparent)
        if (!statusExplicitlySet) {
          originalSetStatus({ code: SpanStatusCode.OK })
        }
        return result
      } catch (err) {
        const skipReason = options.skipReason?.(err)
        if (skipReason) {
          span.setAttribute("moyai.skip_reason", skipReason)
          throw err
        }
        if (options.recordSandboxTransportError) {
          const code = sandboxTransportErrorCode(err) ?? pendingSandboxTransportErrorCodes.get(span)
          if (code) span.setAttribute("moyai.sandbox.transport_error_code", code)
        }
        span.recordException(err instanceof Error ? err : new Error(String(err)))
        originalSetStatus({
          code: SpanStatusCode.ERROR,
          message: err instanceof Error ? err.message : String(err),
        })
        throw err
      } finally {
        pendingSandboxTransportErrorCodes.delete(span)
        span.end()
      }
    },
  )
}

export interface HttpTelemetryOptions {
  ignoredPaths?: string[]
  resolveFallbackTraceparent?: (request: FastifyRequest) => string | undefined
}

declare module "fastify" {
  interface FastifyContextConfig {
    earlyTraceParent?: boolean
  }
}

const httpErrorDetails = new WeakMap<FastifyReply, string>()

export function setHttpErrorDetail(reply: FastifyReply, detail: string): void {
  httpErrorDetails.set(reply, detail)
}

export function registerHttpTelemetry(
  app: FastifyInstance,
  options: HttpTelemetryOptions = {},
): void {
  const ignored = new Set(options.ignoredPaths ?? ["/api/health", "/health", "/activity"])
  const spans = new WeakMap<FastifyRequest, Span>()

  app.addHook("onRequest", (request, reply, done) => {
    const path = request.url.split("?")[0]
    if (ignored.has(path)) {
      done()
      return
    }
    const fallbackTraceparent = options.resolveFallbackTraceparent?.(request)
    const route = request.routeOptions?.url || path
    const name = `${request.method} ${route}`
    const attributes = {
      "http.request.method": request.method,
      "http.route": route,
      "url.path": path,
    }
    const incoming = extractTraceContext(request.headers, fallbackTraceparent)
    const earlyParent = request.routeOptions.config.earlyTraceParent
    const parent = earlyParent ? startEarlyParent(name, attributes, incoming) : incoming
    const span = getTracer().startSpan(name, { kind: SpanKind.SERVER, attributes }, parent)
    spans.set(request, span)
    reply.raw.once("close", () => {
      const pending = spans.get(request)
      if (pending) {
        spans.delete(request)
        if (reply.raw.statusCode) {
          pending.setAttribute("http.response.status_code", reply.raw.statusCode)
        }
        pending.end()
      }
    })
    context.with(earlyParent ? earlyParentContext(parent, span) : trace.setSpan(parent, span), () => done())
  })

  app.addHook("onError", (request, _reply, error, done) => {
    const span = spans.get(request)
    if (span) {
      span.recordException(error)
      span.setStatus({ code: SpanStatusCode.ERROR, message: error.message })
    }
    done()
  })

  app.addHook("onResponse", (request, reply, done) => {
    const span = spans.get(request)
    if (span) {
      spans.delete(request)
      span.setAttribute("http.response.status_code", reply.statusCode)
      const detail = httpErrorDetails.get(reply)
      if (detail) span.setAttribute("moyai.gateway.error_detail", detail)
      if (reply.statusCode >= 500) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: detail ? `HTTP ${reply.statusCode}: ${detail}` : `HTTP ${reply.statusCode}` })
      } else {
        span.setStatus({ code: SpanStatusCode.OK })
      }
      span.end()
    }
    done()
  })
}

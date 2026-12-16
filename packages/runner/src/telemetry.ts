import { AsyncLocalStorage } from "node:async_hooks"
import type { IncomingHttpHeaders } from "node:http"
import type { FastifyInstance, FastifyRequest } from "fastify"
import {
  context,
  defaultTextMapGetter,
  defaultTextMapSetter,
  isSpanContextValid,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
  type Tracer,
} from "@opentelemetry/api"
import { W3CTraceContextPropagator } from "@opentelemetry/core"
import { NodeSDK } from "@opentelemetry/sdk-node"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { Resource } from "@opentelemetry/resources"
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions"

const w3cPropagator = new W3CTraceContextPropagator()
const secretStore = new AsyncLocalStorage<readonly string[]>()

function normalizeSecrets(secrets: Iterable<string | undefined>): string[] {
  const unique = new Set<string>()
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      unique.add(secret)
    }
  }
  return [...unique].sort((a, b) => b.length - a.length)
}

export function withRedactedSecrets<T>(
  secrets: Iterable<string | undefined>,
  fn: () => T,
): T {
  const inherited = secretStore.getStore() ?? []
  const merged = normalizeSecrets([...inherited, ...secrets])
  return secretStore.run(merged, fn)
}

export function redactRunnerText(
  value: string,
  extraSecrets?: Iterable<string | undefined>,
  truncated = false,
): string {
  const active = secretStore.getStore() ?? []
  const secrets = extraSecrets ? normalizeSecrets([...active, ...extraSecrets]) : active
  if (secrets.length === 0 || !value) return value
  let redacted = value
  if (truncated) {
    let end = value.length
    for (const secret of secrets) {
      for (let start = value.indexOf(secret[0], Math.max(0, value.length - secret.length + 1));
        start !== -1 && start < end;
        start = value.indexOf(secret[0], start + 1)) {
        if (secret.startsWith(value.slice(start))) {
          end = start
          break
        }
      }
    }
    if (end < value.length) redacted = value.slice(0, end) + "[REDACTED]"
  }
  for (const secret of secrets) {
    redacted = redacted.replaceAll(secret, "[REDACTED]")
  }
  return redacted
}

export function redactRunnerTextPrefix(value: string): string {
  const redacted = redactRunnerText(value)
  let partial = 0
  for (const secret of secretStore.getStore() ?? []) {
    for (let length = Math.min(secret.length - 1, redacted.length); length > partial; length--) {
      if (redacted.endsWith(secret.slice(0, length))) {
        partial = length
        break
      }
    }
  }
  return redacted.slice(0, redacted.length - partial)
}

export function redactRunnerError(err: unknown): Error {
  const rawMessage = err instanceof Error ? err.message : String(err)
  const safe = new Error(redactRunnerText(rawMessage))
  if (err instanceof Error) {
    safe.name = err.name
    if (err.stack) {
      safe.stack = redactRunnerText(err.stack)
    }
  }
  return safe
}

let sdk: NodeSDK | null = null

export interface RunnerTelemetryOptions {
  endpoint?: string
  serviceName?: string
}

export function initRunnerTelemetry(options: RunnerTelemetryOptions = {}): void {
  const endpoint = options.endpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  if (sdk || !endpoint) return
  let base = endpoint.trim()
  while (base.endsWith("/")) base = base.slice(0, -1)
  if (!base) return
  const serviceName = options.serviceName ?? process.env.OTEL_SERVICE_NAME ?? "moyai-runner"
  sdk = new NodeSDK({
    resource: new Resource({
      [ATTR_SERVICE_NAME]: serviceName,
      [ATTR_SERVICE_VERSION]: "2.0.0",
    }),
    textMapPropagator: w3cPropagator,
    traceExporter: new OTLPTraceExporter({ url: `${base}/v1/traces` }),
  })
  sdk.start()
}

export async function shutdownRunnerTelemetry(): Promise<void> {
  if (!sdk) return
  await sdk.shutdown()
  sdk = null
}

export function getRunnerTracer(): Tracer {
  return trace.getTracer("moyai-runner", "2.0.0")
}

export function extractRunnerTraceContext(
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

export function injectRunnerTraceHeaders(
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

export interface WithRunnerSpanOptions {
  kind?: SpanKind
  parentContext?: Context
}

export async function withRunnerSpan<T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
  options: WithRunnerSpanOptions = {},
): Promise<T> {
  const parent = options.parentContext ?? context.active()
  return getRunnerTracer().startActiveSpan(
    name,
    { kind: options.kind ?? SpanKind.INTERNAL, attributes },
    parent,
    async (span) => {
      try {
        const result = await fn(span)
        span.setStatus({ code: SpanStatusCode.OK })
        return result
      } catch (err) {
        const safeErr = redactRunnerError(err)
        span.recordException(safeErr)
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: safeErr.message,
        })
        throw err
      } finally {
        span.end()
      }
    },
  )
}

export function registerRunnerHttpTelemetry(
  app: FastifyInstance,
  options: {
    ignoredPaths?: string[]
    resolveBodyTraceContext?: (
      request: FastifyRequest,
    ) => { traceparent?: string; tracestate?: string } | undefined
  } = {},
): void {
  const ignored = new Set(options.ignoredPaths ?? ["/health", "/activity"])
  const spans = new WeakMap<FastifyRequest, Span>()
  const ended = new WeakSet<FastifyRequest>()

  const startHttpSpan = (
    request: FastifyRequest,
    reply: { raw: { once: (event: string, cb: () => void) => void; statusCode?: number } },
    fallback?: { traceparent?: string; tracestate?: string },
  ): { span: Span; parentCtx: Context } => {
    const path = request.url.split("?")[0]
    const parentCtx = extractRunnerTraceContext(
      request.headers,
      fallback?.traceparent,
      fallback?.tracestate,
    )
    const route = request.routeOptions?.url || path
    const span = getRunnerTracer().startSpan(
      `${request.method} ${route}`,
      {
        kind: SpanKind.SERVER,
        attributes: {
          "http.request.method": request.method,
          "http.route": route,
          "url.path": path,
        },
      },
      parentCtx,
    )
    spans.set(request, span)
    reply.raw.once("close", () => {
      const pending = spans.get(request)
      if (pending) {
        spans.delete(request)
        ended.add(request)
        if (reply.raw.statusCode) {
          pending.setAttribute("http.response.status_code", reply.raw.statusCode)
        }
        pending.end()
      }
    })
    return { span, parentCtx }
  }

  app.addHook("onRequest", (request, reply, done) => {
    const path = request.url.split("?")[0]
    if (ignored.has(path)) {
      done()
      return
    }
    if (!request.headers.traceparent && options.resolveBodyTraceContext && request.method === "POST") {
      done()
      return
    }
    const { span, parentCtx } = startHttpSpan(request, reply)
    context.with(trace.setSpan(parentCtx, span), () => done())
  })

  if (options.resolveBodyTraceContext) {
    app.addHook("preHandler", (request, reply, done) => {
      const path = request.url.split("?")[0]
      if (ignored.has(path) || spans.has(request) || ended.has(request)) {
        done()
        return
      }
      const fallback = options.resolveBodyTraceContext?.(request)
      const { span, parentCtx } = startHttpSpan(request, reply, fallback)
      context.with(trace.setSpan(parentCtx, span), () => done())
    })
  }

  app.addHook("onError", (request, reply, error, done) => {
    const path = request.url.split("?")[0]
    if (ignored.has(path) || ended.has(request)) {
      done()
      return
    }
    const span = spans.get(request) ?? startHttpSpan(request, reply).span
    const safeErr = redactRunnerError(error)
    span.recordException(safeErr)
    span.setStatus({ code: SpanStatusCode.ERROR, message: safeErr.message })
    done()
  })

  app.addHook("onResponse", (request, reply, done) => {
    const path = request.url.split("?")[0]
    if (ignored.has(path) || ended.has(request)) {
      done()
      return
    }
    const span = spans.get(request) ?? startHttpSpan(request, reply).span
    spans.delete(request)
    ended.add(request)
    span.setAttribute("http.response.status_code", reply.statusCode)
    if (reply.statusCode >= 500) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${reply.statusCode}` })
    } else {
      span.setStatus({ code: SpanStatusCode.OK })
    }
    span.end()
    done()
  })
}

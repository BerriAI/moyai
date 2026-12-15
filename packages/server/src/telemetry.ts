import { trace, metrics, SpanStatusCode, type Span, type Tracer } from "@opentelemetry/api"
import { NodeSDK } from "@opentelemetry/sdk-node"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http"
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics"
import { Resource } from "@opentelemetry/resources"
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions"
import type { AppConfig } from "./config.js"

let sdk: NodeSDK | null = null

export function initTelemetry(config: AppConfig): void {
  if (sdk || !config.otelEndpoint) return
  let base = config.otelEndpoint.trim()
  while (base.endsWith("/")) base = base.slice(0, -1)
  sdk = new NodeSDK({
    resource: new Resource({
      [ATTR_SERVICE_NAME]: config.otelServiceName,
      [ATTR_SERVICE_VERSION]: "2.0.0",
    }),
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

const meter = metrics.getMeter("moyai-server", "2.0.0")

export const moyaiMetrics = {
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
  checkpointLatencyMs: meter.createHistogram("moyai.sandbox.checkpoint_latency_ms", {
    description: "Duration of workspace + harness state checkpointing",
    unit: "ms",
  }),
  runFailures: meter.createCounter("moyai.run.failures", {
    description: "Total failed runs",
  }),
}

export async function withSpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean>,
  fn: (span: Span, traceparent: string) => Promise<T>,
): Promise<T> {
  return getTracer().startActiveSpan(name, { attributes }, async (span) => {
    const ctx = span.spanContext()
    const traceparent = `00-${ctx.traceId}-${ctx.spanId}-01`
    try {
      const result = await fn(span, traceparent)
      span.setStatus({ code: SpanStatusCode.OK })
      return result
    } catch (err) {
      span.recordException(err instanceof Error ? err : new Error(String(err)))
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: err instanceof Error ? err.message : String(err),
      })
      throw err
    } finally {
      span.end()
    }
  })
}

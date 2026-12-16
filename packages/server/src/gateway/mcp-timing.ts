import { context, createContextKey, SpanStatusCode, type Context, type Span } from "@opentelemetry/api"
import { getTracer } from "../telemetry.js"

const mcpTiming = createContextKey("moyai.gateway.mcp_timing")

export function mcpTimingContext(parent: Context): Context {
  return parent.setValue(mcpTiming, true)
}

function finish(span: Span, success: boolean) {
  span.setStatus({ code: success ? SpanStatusCode.OK : SpanStatusCode.ERROR })
  span.end()
}

export async function timeMcpGrant<T>(lookup: () => Promise<T>): Promise<T> {
  const parent = context.active()
  if (!parent.getValue(mcpTiming)) return lookup()
  const span = getTracer().startSpan("moyai.gateway.mcp_grant", {}, parent)
  let success = false
  try {
    const value = await lookup()
    success = true
    return value
  } finally {
    finish(span, success)
  }
}

export function timeMcpDpop(proof: () => string): string {
  const parent = context.active()
  if (!parent.getValue(mcpTiming)) return proof()
  const span = getTracer().startSpan("moyai.gateway.mcp_dpop", {}, parent)
  let success = false
  try {
    const value = proof()
    success = true
    return value
  } finally {
    finish(span, success)
  }
}

type Outcome = "first_byte" | "complete" | "empty" | "limit_reached" | "truncated" | "cancelled" | "error"

export function startMcpUpstreamTiming(parent: Context) {
  let firstByte: Span | undefined = getTracer().startSpan("moyai.gateway.mcp_upstream_first_byte", {}, parent)
  let complete: Span | undefined = getTracer().startSpan("moyai.gateway.mcp_upstream_complete", {}, parent)
  const end = (span: Span, outcome: Outcome) => {
    span.setAttribute("moyai.gateway.outcome", outcome)
    finish(span, outcome !== "error" && outcome !== "cancelled")
  }
  const markFirstByte = (outcome: Outcome) => {
    if (!firstByte) return
    end(firstByte, outcome)
    firstByte = undefined
  }
  const endRequest = (outcome: Exclude<Outcome, "first_byte">) => {
    markFirstByte(outcome === "complete" ? "empty" : outcome)
    if (!complete) return
    end(complete, outcome)
    complete = undefined
  }
  return {
    end: endRequest,
    observe(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
      const reader = body.getReader()
      return new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read()
            if (done) {
              endRequest("complete")
              controller.close()
            } else {
              if (value.byteLength) markFirstByte("first_byte")
              controller.enqueue(value)
            }
          } catch (error) {
            endRequest("error")
            controller.error(error)
          }
        },
        cancel(reason) {
          endRequest("cancelled")
          return reader.cancel(reason)
        },
      }, { highWaterMark: 0 })
    },
  }
}

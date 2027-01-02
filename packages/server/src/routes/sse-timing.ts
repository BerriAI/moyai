import { pipeline, Transform, type Readable } from "node:stream"
import type { Span } from "@opentelemetry/api"

const MAX_FRAME_BYTES = 8192

function classify(frame: Buffer) {
  let event: string | undefined
  const data: string[] = []
  for (const line of frame.toString("utf8").split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).replace(/^ /, "")
    if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
  }
  if (!data.length) return
  const body = JSON.parse(data.join("\n")) as {
    type?: unknown; content_block?: { type?: unknown }; delta?: { type?: unknown; text?: unknown }
  } | null
  const type = event || body?.type
  if (type === "message_start") return { kind: "message_start" }
  const block = type === "content_block_start" ? body?.content_block?.type
    : type === "content_block_delta" ? body?.delta?.type : undefined
  if (block === "thinking" || block === "thinking_delta") return {
    kind: "thinking",
    thinkingStart: block === "thinking",
    thinkingDelta: block === "thinking_delta",
  }
  if (block === "tool_use" || block === "input_json_delta") return { kind: "tool_use" }
  if (block === "text" || block === "text_delta") return {
    kind: "text",
    textDelta: block === "text_delta" && typeof body?.delta?.text === "string" && body.delta.text.length > 0,
  }
  return { kind: "other" }
}

type TokenObserver = (kind: string, receivedAt: number) => void

export function observeFirstChunk(source: Readable, onFirstToken: TokenObserver): Readable {
  let seen = false
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (!seen && chunk.length) {
        seen = true
        onFirstToken("chunk", performance.timeOrigin + performance.now())
      }
      done(null, chunk)
    },
  })
  pipeline(source, stream, () => {})
  return stream
}

export function observeAnthropicSse(
  source: Readable, span: Span, onFirstToken?: TokenObserver, onFirstText?: (receivedAt: number) => void,
): Readable {
  const frame = Buffer.alloc(MAX_FRAME_BYTES)
  let frameBytes = 0
  let lineBytes = 0
  let lastLineByte: number | undefined
  let oversized = false
  let firstBytes = false
  let firstEvent = false
  let firstContent = false
  let firstThinkingStart = false
  let firstThinkingDelta = false
  let firstText = false

  const inspect = (chunk: Buffer, receivedAt: number) => {
    for (let offset = 0; offset < chunk.length;) {
      if (firstEvent && firstContent && firstThinkingStart && firstThinkingDelta && firstText) return
      const lf = chunk.indexOf(10, offset)
      const end = lf === -1 ? chunk.length : lf
      if (end > offset) lastLineByte = chunk[end - 1]
      lineBytes += end - offset
      const blank = lf !== -1 && (lineBytes === 0 || (lineBytes === 1 && lastLineByte === 13))
      if (blank) {
        if (!oversized && frameBytes > 0) {
          let event: ReturnType<typeof classify>
          try { event = classify(frame.subarray(0, frameBytes)) } catch { /* Malformed frame. */ }
          if (event) {
            const { kind } = event
            const attrs = { "sse.event.kind": kind }
            if (!firstEvent) {
              firstEvent = true
              span.addEvent("sse.first_event", attrs, receivedAt)
            }
            if (!firstContent && (kind === "thinking" || kind === "tool_use" || kind === "text")) {
              firstContent = true
              span.addEvent("sse.first_content", attrs, receivedAt)
              onFirstToken?.(event.textDelta ? "text_delta" : kind, receivedAt)
            }
            if (!firstThinkingStart && event.thinkingStart) {
              firstThinkingStart = true
              span.addEvent("sse.first_thinking_block_start", receivedAt)
            }
            if (!firstThinkingDelta && event.thinkingDelta) {
              firstThinkingDelta = true
              span.addEvent("sse.first_thinking", receivedAt)
            }
            if (!firstText && event.textDelta) {
              firstText = true
              span.addEvent("sse.first_text_delta", receivedAt)
              onFirstText?.(receivedAt)
            }
          }
        }
        oversized = false
        frameBytes = 0
      } else if (!oversized) {
        const size = end - offset + (lf === -1 ? 0 : 1)
        if (frameBytes + size > frame.length) oversized = true
        else {
          chunk.copy(frame, frameBytes, offset, offset + size)
          frameBytes += size
        }
      }
      if (lf !== -1) {
        lineBytes = 0
        lastLineByte = undefined
      }
      offset = lf === -1 ? end : lf + 1
    }
  }

  const stream = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const receivedAt = performance.timeOrigin + performance.now()
      if (!firstBytes && chunk.length) {
        firstBytes = true
        span.addEvent("sse.first_bytes", receivedAt)
      }
      this.push(chunk)
      inspect(chunk, receivedAt)
      done()
    },
  })
  pipeline(source, stream, () => {})
  return stream
}

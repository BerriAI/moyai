import type { ServerResponse } from "node:http"
import type { RunnerStreamEvent } from "@moyai/shared"
import { StaleWriterError } from "./activity.js"

// Postgres holds committed output. Retain a bounded tail only for the interval
// between a worker's last commit and a replacement attaching to this process.
const MAX_REPLAY_BYTES = 8 * 1024 * 1024
const MAX_OBSERVER_BUFFER_BYTES = 1 * 1024 * 1024
const KEEPALIVE_MS = 20_000

export class TurnStream {
  private readonly lines: string[] = []
  private dropped = 0
  private bytes = 0
  private response?: { stream: ServerResponse; keepalive: NodeJS.Timeout }
  private readonly observers = new Set<{ stream: ServerResponse; keepalive: NodeJS.Timeout }>()
  private readonly approvalExpiries = new Map<string, (() => void) | undefined>()
  private finished = false
  private completedLine?: string
  private nativeSessionLine?: string

  constructor(
    readonly runId: string,
    readonly sessionId: string,
    readonly epoch: number,
    private readonly keepaliveMs = KEEPALIVE_MS,
  ) {}

  isFinished(): boolean {
    return this.finished
  }

  completedResult(): unknown {
    if (this.completedLine) return JSON.parse(this.completedLine)
  }

  nativeSessionId(): string | undefined {
    if (!this.nativeSessionLine) return
    return (JSON.parse(this.nativeSessionLine) as { nativeSessionId: string }).nativeSessionId
  }

  trackApprovalExpiry(approvalId: string, acknowledge?: () => void): void {
    this.approvalExpiries.set(approvalId, acknowledge)
  }

  acknowledgeApprovalExpiry(approvalId: string): boolean {
    if (!this.approvalExpiries.has(approvalId)) return false
    const acknowledge = this.approvalExpiries.get(approvalId)
    this.approvalExpiries.set(approvalId, undefined)
    acknowledge?.()
    return true
  }

  attach(response: ServerResponse, after: number) {
    if (!Number.isSafeInteger(after) || after < this.dropped || after > this.dropped + this.lines.length) {
      throw new StaleWriterError("Runner replay cursor unavailable. Review the workspace before continuing.")
    }
    this.endResponse()
    response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" })
    response.flushHeaders()
    for (let i = after - this.dropped; i < this.lines.length; i++) response.write(this.lines[i])
    if (this.finished) return response.end()
    const keepalive = setInterval(() => {
      if (!response.destroyed && !response.writableEnded && !response.writableNeedDrain) response.write("\n")
    }, this.keepaliveMs).unref()
    const attached = { stream: response, keepalive }
    this.response = attached
    response.once("close", () => {
      clearInterval(keepalive)
      if (this.response === attached) this.response = undefined
    })
  }

  /** Attach a passive observer (e.g. peer sandbox ACP) without displacing the control-plane stream. */
  attachObserver(response: ServerResponse, after: number) {
    if (!Number.isSafeInteger(after) || after < this.dropped || after > this.dropped + this.lines.length) {
      throw new StaleWriterError("Runner replay cursor unavailable. Review the workspace before continuing.")
    }
    response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" })
    response.flushHeaders()
    for (let i = after - this.dropped; i < this.lines.length; i++) response.write(this.lines[i])
    if (this.finished) return response.end()
    const keepalive = setInterval(() => {
      if (!response.destroyed && !response.writableEnded && !response.writableNeedDrain) response.write("\n")
    }, this.keepaliveMs).unref()
    const observer = { stream: response, keepalive }
    this.observers.add(observer)
    response.once("close", () => {
      clearInterval(keepalive)
      this.observers.delete(observer)
    })
  }

  emit(event: RunnerStreamEvent, secrets: string[]) {
    const line = JSON.stringify(event, function (key, value) {
      if (typeof value !== "string" || (this === event && key === "type")) return value
      for (const secret of secrets) value = value.replaceAll(secret, "[REDACTED]")
      return value
    }) + "\n"
    if (event.type === "complete") this.completedLine = line
    if (event.type === "native_session") this.nativeSessionLine = line
    this.lines.push(line)
    this.bytes += Buffer.byteLength(line)
    while (this.bytes > MAX_REPLAY_BYTES) {
      this.bytes -= Buffer.byteLength(this.lines.shift()!)
      this.dropped++
    }
    this.response?.stream.write(line)
    this.response?.keepalive.refresh()
    for (const observer of this.observers) {
      if (observer.stream.destroyed || observer.stream.writableEnded) {
        clearInterval(observer.keepalive)
        this.observers.delete(observer)
        continue
      }
      if (observer.stream.writableLength > MAX_OBSERVER_BUFFER_BYTES) {
        clearInterval(observer.keepalive)
        observer.stream.destroy()
        this.observers.delete(observer)
        continue
      }
      observer.stream.write(line)
      observer.keepalive.refresh()
    }
  }

  finish() {
    this.finished = true
    this.endResponse()
    for (const observer of this.observers) {
      clearInterval(observer.keepalive)
      observer.stream.end()
    }
    this.observers.clear()
  }

  private endResponse() {
    const attached = this.response
    if (!attached) return
    this.response = undefined
    clearInterval(attached.keepalive)
    attached.stream.end()
  }
}

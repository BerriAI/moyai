import type { ServerResponse } from "node:http"
import type { RunnerStreamEvent } from "@moyai/shared"
import { StaleWriterError } from "./activity.js"

// Postgres holds committed output. Retain a bounded tail only for the interval
// between a worker's last commit and a replacement attaching to this process.
const MAX_REPLAY_BYTES = 8 * 1024 * 1024

export class TurnStream {
  private readonly lines: string[] = []
  private dropped = 0
  private bytes = 0
  private response?: ServerResponse
  private finished = false

  constructor(readonly runId: string, readonly sessionId: string, readonly epoch: number) {}

  get hasActiveListener(): boolean {
    return this.response !== undefined && !this.response.destroyed && !this.response.writableEnded
  }

  attach(response: ServerResponse, after: number) {
    if (!Number.isSafeInteger(after) || after < this.dropped || after > this.dropped + this.lines.length) {
      throw new StaleWriterError("Runner replay cursor unavailable. Review the workspace before continuing.")
    }
    this.response?.end()
    response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" })
    response.flushHeaders()
    for (let i = after - this.dropped; i < this.lines.length; i++) response.write(this.lines[i])
    if (this.finished) return response.end()
    this.response = response
    response.on("close", () => {
      if (this.response === response) this.response = undefined
    })
  }

  emit(event: RunnerStreamEvent, secrets: string[]) {
    const line = JSON.stringify(event, (_key, value) => {
      if (typeof value !== "string") return value
      for (const secret of secrets) value = value.replaceAll(secret, "[REDACTED]")
      return value
    }) + "\n"
    this.lines.push(line)
    this.bytes += Buffer.byteLength(line)
    while (this.bytes > MAX_REPLAY_BYTES) {
      this.bytes -= Buffer.byteLength(this.lines.shift()!)
      this.dropped++
    }
    this.response?.write(line)
  }

  finish() {
    this.finished = true
    this.response?.end()
    this.response = undefined
  }
}

import type { RunnerActivity } from "@moyai/shared"

export class ActivityTracker {
  private sessionId: string | null = null
  private writerEpoch = 0
  private activeRuns = new Map<string, AbortController>()
  private backgroundProcesses = new Set<number>()

  bind(sessionId: string, writerEpoch: number): void {
    if (this.sessionId && this.sessionId !== sessionId) {
      throw new Error(`Sandbox already bound to session ${this.sessionId}`)
    }
    if (writerEpoch < this.writerEpoch) {
      throw new StaleWriterError(
        `Stale writer epoch ${writerEpoch}; current authoritative epoch is ${this.writerEpoch}`,
      )
    }
    this.sessionId = sessionId
    this.writerEpoch = writerEpoch
  }

  assertEpoch(sessionId: string, writerEpoch: number): void {
    if (this.sessionId && this.sessionId !== sessionId) {
      throw new StaleWriterError(`Sandbox bound to session ${this.sessionId}, not ${sessionId}`)
    }
    if (writerEpoch < this.writerEpoch) {
      throw new StaleWriterError(
        `Stale writer epoch ${writerEpoch}; current authoritative epoch is ${this.writerEpoch}`,
      )
    }
    this.sessionId = sessionId
    this.writerEpoch = writerEpoch
  }

  startRun(runId: string): AbortController {
    const controller = new AbortController()
    this.activeRuns.set(runId, controller)
    return controller
  }

  finishRun(runId: string): void {
    this.activeRuns.delete(runId)
  }

  isRunActive(runId: string): boolean {
    const controller = this.activeRuns.get(runId)
    return controller !== undefined && !controller.signal.aborted
  }

  interruptRun(runId: string, reason?: unknown): boolean {
    const controller = this.activeRuns.get(runId)
    if (!controller) return false
    controller.abort(reason)
    return true
  }

  trackBackgroundPid(pid: number): void {
    this.backgroundProcesses.add(pid)
  }

  untrackBackgroundPid(pid: number): void {
    this.backgroundProcesses.delete(pid)
  }

  reset(): void {
    const state = this.getActivity()
    if (!state.canRelease) {
      throw new StaleWriterError(state.reason ?? "Cannot reset sandbox while work is active")
    }
    this.sessionId = null
    this.writerEpoch = 0
  }

  getActivity(): RunnerActivity {
    const activeTurns = this.activeRuns.size
    const bgCount = this.backgroundProcesses.size
    const canRelease = activeTurns === 0 && bgCount === 0
    return {
      activeTurns,
      backgroundProcesses: bgCount,
      canRelease,
      writerEpoch: this.writerEpoch,
      sessionId: this.sessionId,
      reason: canRelease
        ? undefined
        : `Active work in progress (${activeTurns} turns, ${bgCount} background processes)`,
    }
  }
}

export class StaleWriterError extends Error {
  readonly statusCode = 409
  constructor(message: string) {
    super(message)
    this.name = "StaleWriterError"
  }
}

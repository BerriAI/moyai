import { randomUUID } from "node:crypto"
import type { ComputerAction, ComputerState, RunnerStreamEvent, RunnerTurnRequest } from "@moyai/shared"
import type { WebSocket } from "ws"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { NativeClaude, stopNativeClaude } from "../native-claude.js"
import { Capture } from "./capture.js"
import { Display } from "./display.js"
import { streamDesktop } from "./stream.js"

interface Viewer {
  display: Display
  clientId: string
  socket: WebSocket
  stop: () => Promise<void>
}

interface Handoff {
  request: NonNullable<ComputerState["request"]>
  finishWaiting: (outcome: HandoffOutcome) => void
}

type HandoffOutcome = "confirmed" | "cancelled" | "timed_out"

const desktopConflicts = {
  "computer.desktop_busy": "A person is using the computer. Wait for control to return.",
  "computer.desktop_observation_required": "Control changed. Inspect the current screen before acting.",
  "computer.handoff_pending": "A handoff is already in progress.",
  "computer.desktop_closed": "The desktop is no longer available.",
} as const

export class DesktopConflict extends Error {
  readonly statusCode = 409

  constructor(readonly errorClass: keyof typeof desktopConflicts) {
    super(desktopConflicts[errorClass])
  }
}

function busy(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 409 })
}

// One actor owns this runner's desktop. Serialize claim, action and release at
// the same boundary so an in-flight click cannot land after a human takes over.
export class Computer {
  constructor(private readonly workspace = "/workspace") {}

  private native?: NativeClaude

  nativeTurn(req: RunnerTurnRequest, signal: AbortSignal, emit: (event: RunnerStreamEvent) => void) {
    return this.serial(async () => {
      if (this.owner) busy("Finish signing in before sending another message.")
      const email = req.nativeClaude!.email
      if (!this.native) {
        await stopNativeClaude(true)
        this.native = new NativeClaude(email, req.gatewayBaseUrl)
      }
      if (this.native.email !== email || this.native.route !== req.gatewayBaseUrl) busy("Claude Code account changed. Start a new session.")
      await this.native.turn(req.prompt, signal, emit)
    })
  }

  private display?: Display
  private readonly helpers = new Set<number>()
  private capture?: Capture
  private queue = Promise.resolve()
  private readonly viewers = new Set<Viewer>()
  private owner?: Viewer
  private handoff?: Handoff
  private observeFirst = false
  private closed = false
  private pending = 0

  get busy() {
    return !!(this.pending || this.viewers.size || this.handoff || this.capture?.recording)
  }

  // A human has taken or is taking control of the desktop. Passive viewers and
  // recordings don't conflict with git workspace operations.
  get hasHumanControl() {
    return !!(this.owner || this.handoff)
  }

  async state(): Promise<ComputerState> {
    const media = await this.capture?.files.list() ?? []
    return {
      available: true, subscriptions: true, nativeClaude: this.native ? true : undefined, running: !!this.display, controlled: !!this.owner,
      recording: !!this.capture?.recording, recordingError: this.capture?.recordingError,
      request: this.handoff?.request ?? null,
      media,
    }
  }

  readMedia(id: string) { return this.capture?.files.read(id) }
  readCapture(path: string) { return this.capture?.files.readPath(path) }
  helperPids(): Iterable<number> { return this.helpers.values() }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    this.pending++
    const task = this.queue.then(async () => {
      if (this.closed) throw new DesktopConflict("computer.desktop_closed")
      return fn()
    }).finally(() => { this.pending-- })
    this.queue = task.then(() => {}, () => {})
    return task
  }

  private async open() {
    if (!this.display) {
      this.display = await Display.start(this.helpers)
      this.capture = new Capture(this.display, work => { void this.serial(work).catch(() => {}) })
    }
    return { display: this.display, capture: this.capture! }
  }

  agent(observe: boolean, signal: AbortSignal, action: (display: Display, capture: Capture) => Promise<CallToolResult>) {
    return this.serial(async () => {
      signal.throwIfAborted()
      if (this.handoff) throw new DesktopConflict("computer.handoff_pending")
      if (this.owner) throw new DesktopConflict("computer.desktop_busy")
      if (!observe && this.observeFirst) throw new DesktopConflict("computer.desktop_observation_required")
      const { display, capture } = await this.open()
      signal.throwIfAborted()
      const result = await action(display, capture)
      signal.throwIfAborted()
      if (observe && !result.isError) this.observeFirst = false
      return result
    })
  }

  async request(reason: string, signIn: boolean, signal: AbortSignal, timeoutMs?: number) {
    // Never hold the queue while waiting for a human.
    const { result } = await this.serial(async () => {
      signal.throwIfAborted()
      if (this.handoff) throw new DesktopConflict("computer.handoff_pending")
      if (this.owner && this.owner.display !== this.display) throw new DesktopConflict("computer.desktop_busy")
      const { capture } = await this.open()
      await capture.pause()
      if (signal.aborted) {
        if (!this.owner) await capture.endPause("resume")
        signal.throwIfAborted()
      }
      const request = { id: randomUUID(), reason, signIn }
      const settle = (outcome: "cancelled" | "timed_out") => {
        void this.serial(async () => {
          const handoff = this.handoff
          if (handoff?.request.id !== request.id) return
          if (signIn) handoff.finishWaiting(outcome)
          else await this.answer(request.id, outcome)
        }).catch(() => {})
      }
      const cancel = () => settle("cancelled")
      const result = new Promise<HandoffOutcome>(resolve => {
        signal.addEventListener("abort", cancel, { once: true })
        const timer = timeoutMs === undefined ? undefined : setTimeout(() => settle("timed_out"), timeoutMs)
        this.handoff = { request, finishWaiting: outcome => {
          clearTimeout(timer)
          signal.removeEventListener("abort", cancel)
          resolve(outcome)
        } }
      })
      return { result }
    })
    return result
  }

  private async answer(id: string, outcome: HandoffOutcome) {
    if (this.handoff?.request.id !== id) busy("That request has already been answered.")
    const { finishWaiting } = this.handoff
    // Keep the request pending until recording has resumed or stopped. Never
    // resume a cancelled handoff while the private form might still be visible.
    try {
      if (outcome !== "confirmed") await this.capture?.endPause("stop")
      else if (!this.owner) await this.capture?.endPause("resume")
    } finally {
      this.handoff = undefined
      this.observeFirst = true
      finishWaiting(outcome)
    }
  }

  private async disconnect(view: Viewer) {
    if (!this.viewers.delete(view)) return
    view.socket.terminate()
    if (this.owner !== view) return view.stop()
    try {
      await view.stop()
    } finally {
      this.owner = undefined
      this.observeFirst = true
      if (!this.closed) {
        await this.display?.run("xdotool", "mouseup", "1", "mouseup", "2", "mouseup", "3",
          "keyup", "Control_L", "keyup", "Shift_L", "keyup", "Alt_L", "keyup", "Super_L").catch(() => {})
        if (!this.handoff) await this.capture?.endPause("resume")
      }
    }
  }

  connect(socket: WebSocket, clientId: string, mode: "view" | "control" | "claude" | "codex") {
    return this.serial(async () => {
      if (this.owner) busy("Another tab has control.")
      const control = mode !== "view"
      const subscription = mode === "claude" || mode === "codex"
      if (this.native && mode === "codex") busy("This session uses Claude Code.")
      if (subscription && this.handoff) busy("Finish the handoff first.")
      const { display, capture } = await this.open()
      if (socket.readyState !== socket.OPEN) return
      // A subscription screen never becomes the agent's display or capture source.
      let screen = display
      let stopStream: () => Promise<void>
      try {
        if (control) {
          await capture.pause()
          await Promise.all([...this.viewers].map(v => this.disconnect(v)))
        }
        if (subscription) {
          if (this.native) {
            await stopNativeClaude(true)
            this.native = new NativeClaude(this.native.email, this.native.route)
          }
          screen = await Display.start({ command: mode, workspace: this.workspace, login: this.native?.email })
        }
        if (socket.readyState !== socket.OPEN) throw new Error("Viewer disconnected")
        stopStream = await streamDesktop(screen, socket, control)
      } catch (error) {
        try {
          if (screen !== display) await screen.close()
        } finally {
          if (control && !this.handoff) await capture.endPause("resume")
        }
        throw error
      }
      const stop = async () => {
        try {
          await stopStream()
        } finally {
          if (screen !== display) await screen.close()
        }
      }
      const view = { clientId, socket, stop, display: screen }
      this.viewers.add(view)
      if (control) this.owner = view
      screen.onTerminalExit(() => socket.terminate())
      if (socket.readyState !== socket.OPEN) return this.disconnect(view)
      socket.once("close", () => { void this.serial(() => this.disconnect(view)).catch(() => {}) })
    })
  }

  action(command: ComputerAction) {
    return this.serial(async () => {
      if (command.action === "signOutClaude") {
        if (!this.native || this.owner) busy("Close the sign-in screen first.")
        await stopNativeClaude(true)
        this.native = new NativeClaude(this.native.email, this.native.route)
      } else if (command.action === "paste") {
        if (this.owner?.clientId !== command.clientId) busy("Take control before pasting.")
        await this.owner.display.paste(command.text)
      } else if ("clientId" in command) {
        if (this.owner && this.owner.clientId !== command.clientId) busy("Another tab has control.")
        if ("requestId" in command && this.handoff?.request.id !== command.requestId) busy("Request expired.")
        if (this.owner) await this.disconnect(this.owner)
        if ("requestId" in command) await this.answer(command.requestId, command.action === "confirm" ? "confirmed" : "cancelled")
      } else {
        const { capture } = await this.open()
        if (command.action !== "open" && (this.owner || this.handoff)) busy("Capture is paused during handoff.")
        if (command.action === "screenshot") await capture.screenshot(true)
        if (command.action === "record") await capture.start("user")
        if (command.action === "stop") await capture.stop()
      }
      return this.state()
    })
  }

  // A normal chat must not wait for desktop startup or a viewer reconnect.
  // Manual recordings belong to the user and can span several turns.
  async finishTurn() {
    if (!this.capture?.startedByAgent) return
    await this.serial(async () => {
      if (this.capture?.startedByAgent) await this.capture.stop()
    })
  }

  async close() {
    this.closed = true
    await this.queue
    this.handoff?.finishWaiting("cancelled")
    await Promise.all([...this.viewers].map(view => this.disconnect(view)))
    await this.capture?.pause()
    await this.display?.close()
    if (this.native) await stopNativeClaude(true)
  }
}

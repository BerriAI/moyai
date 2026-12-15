import { randomUUID } from "node:crypto"
import type { ComputerAction, ComputerState } from "@moyai/shared"
import type { WebSocket } from "ws"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { Capture } from "./capture.js"
import { Display } from "./display.js"
import { streamDesktop } from "./stream.js"

interface Viewer {
  clientId: string
  socket: WebSocket
  stop: () => Promise<void>
}

interface Handoff {
  request: NonNullable<ComputerState["request"]>
  answer: (confirmed: boolean) => void
}

function busy(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 409 })
}

// One actor owns this runner's desktop. Serialize claim, action and release at
// the same boundary so an in-flight click cannot land after a human takes over.
export class Computer {
  private display?: Display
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

  state(): ComputerState {
    return {
      available: true, running: !!this.display, controlled: !!this.owner,
      recording: !!this.capture?.recording, request: this.handoff?.request ?? null,
      media: this.capture?.media ?? [],
    }
  }

  mediaPath(id: string) { return this.capture?.path(id) }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    this.pending++
    const task = this.queue.then(async () => {
      if (this.closed) busy("The desktop is no longer available.")
      return fn()
    }).finally(() => { this.pending-- })
    this.queue = task.then(() => {}, () => {})
    return task
  }

  private async open() {
    if (!this.display) {
      this.display = await Display.start()
      this.capture = new Capture(this.display, work => { void this.serial(work).catch(() => {}) })
    }
    return { display: this.display, capture: this.capture! }
  }

  agent(observe: boolean, signal: AbortSignal, action: (display: Display, capture: Capture) => Promise<CallToolResult>) {
    return this.serial(async () => {
      signal.throwIfAborted()
      if (this.owner || this.handoff) busy("A person is using the computer. Wait for control to return.")
      if (!observe && this.observeFirst) busy("Control changed. Inspect the current screen before acting.")
      const { display, capture } = await this.open()
      signal.throwIfAborted()
      const result = await action(display, capture)
      if (observe && !result.isError) this.observeFirst = false
      return result
    })
  }

  async request(reason: string, signIn: boolean, signal: AbortSignal) {
    // Never hold the queue while waiting for a human.
    const { result } = await this.serial(async () => {
      signal.throwIfAborted()
      if (this.handoff || this.owner) busy("A handoff is already in progress.")
      const { capture } = await this.open()
      await capture.pause()
      if (signal.aborted) {
        await capture.resume()
        signal.throwIfAborted()
      }
      const request = { id: randomUUID(), reason, signIn }
      const cancel = () => { void this.serial(() => this.answer(request.id, false)).catch(() => {}) }
      const result = new Promise<boolean>(resolve => {
        signal.addEventListener("abort", cancel, { once: true })
        this.handoff = { request, answer: confirmed => {
          signal.removeEventListener("abort", cancel)
          resolve(confirmed)
        } }
      })
      return { result }
    })
    return result
  }

  private async answer(id: string, confirmed: boolean) {
    if (this.handoff?.request.id !== id) busy("That request has already been answered.")
    const { answer } = this.handoff
    this.handoff = undefined
    this.observeFirst = true
    answer(confirmed)
    // A cancelled or timed-out handoff may still show the private form.
    if (!confirmed && this.capture?.recording) await this.capture.stop()
    else if (!this.owner) await this.capture?.resume()
  }

  private async disconnect(view: Viewer) {
    if (!this.viewers.delete(view)) return
    view.socket.terminate()
    await view.stop()
    if (this.owner !== view) return
    this.owner = undefined
    this.observeFirst = true
    if (this.closed) return
    await this.display?.run("xdotool", "mouseup", "1", "mouseup", "2", "mouseup", "3",
      "keyup", "Control_L", "keyup", "Shift_L", "keyup", "Alt_L", "keyup", "Super_L").catch(() => {})
    if (!this.handoff) await this.capture?.resume()
  }

  connect(socket: WebSocket, clientId: string, control: boolean) {
    return this.serial(async () => {
      if (this.owner) busy("Another tab has control.")
      const { display, capture } = await this.open()
      if (socket.readyState !== socket.OPEN) return
      if (control) {
        await capture.pause()
        await Promise.all([...this.viewers].map(v => this.disconnect(v)))
      }
      const stop = await streamDesktop(display, socket, control).catch(async error => {
        if (control && !this.handoff) await capture.resume()
        throw error
      })
      const view = { clientId, socket, stop }
      this.viewers.add(view)
      if (control) this.owner = view
      if (socket.readyState !== socket.OPEN) return this.disconnect(view)
      socket.once("close", () => { void this.serial(() => this.disconnect(view)).catch(() => {}) })
    })
  }

  action(command: ComputerAction) {
    return this.serial(async () => {
      if (command.action === "paste") {
        if (this.owner?.clientId !== command.clientId) busy("Take control before pasting.")
        await this.display!.paste(command.text)
      } else if ("clientId" in command) {
        if (this.owner && this.owner.clientId !== command.clientId) busy("Another tab has control.")
        if ("requestId" in command && this.handoff?.request.id !== command.requestId) busy("Request expired.")
        if (this.owner) await this.disconnect(this.owner)
        if ("requestId" in command) await this.answer(command.requestId, command.action === "confirm")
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

  // Finish after any in-flight tool. A manual recording may span several turns.
  finishTurn() {
    return this.serial(async () => {
      if (this.capture?.startedByAgent) await this.capture.stop()
    })
  }

  async close() {
    this.closed = true
    await this.queue
    this.handoff?.answer(false)
    await Promise.all([...this.viewers].map(view => this.disconnect(view)))
    await this.capture?.pause()
    await this.display?.close()
  }
}

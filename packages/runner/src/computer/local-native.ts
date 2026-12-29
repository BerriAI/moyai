import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"

const exec = promisify(execFile)
export interface LocalPermissions { accessibilityTrusted: boolean; screenCaptureGranted: boolean; allGranted: boolean }
export interface NativeComputer {
  permissions(): Promise<LocalPermissions>
  requestPermissions(): Promise<void>
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult>
  close(): Promise<void>
  readonly pid: number | null
}

/** The packaged native helper operates the person's running apps, retaining their profiles and sign-ins. */
export class MacComputer implements NativeComputer {
  private client?: Client
  private transport?: StdioClientTransport
  private unsettled = false
  private get command() {
    const require = createRequire(import.meta.url)
    return join(dirname(require.resolve("open-computer-use/package.json")), "bin", "ocu")
  }
  // The helper needs the login user's desktop environment, never gateway keys or session secrets.
  private readonly env = Object.fromEntries(Object.entries({
    HOME: homedir(), PATH: process.env.PATH, LANG: process.env.LANG ?? "en_US.UTF-8", TMPDIR: process.env.TMPDIR,
    OPEN_COMPUTER_USE_IMAGE_FORMAT: "png",
  }).filter((entry): entry is [string, string] => entry[1] !== undefined))

  async permissions(): Promise<LocalPermissions> {
    const { stdout } = await exec(process.execPath, [this.command, "doctor", "--json"], {
      env: this.env, timeout: 10000, maxBuffer: 65536,
    })
    const result = JSON.parse(stdout)
    if (result.platform !== "macos" || typeof result.accessibilityTrusted !== "boolean" || typeof result.screenCaptureGranted !== "boolean") {
      throw new Error("The local computer helper returned an invalid permission status.")
    }
    return { accessibilityTrusted: result.accessibilityTrusted, screenCaptureGranted: result.screenCaptureGranted,
      allGranted: result.accessibilityTrusted && result.screenCaptureGranted }
  }

  async requestPermissions() {
    await exec(process.execPath, [this.command, "doctor"], { env: this.env, timeout: 10000, maxBuffer: 65536 })
  }

  get pid() { return this.transport?.pid ?? null }

  private async drain() {
    if (!this.unsettled) return
    // OCU 1.1.7's stdio proxy processes requests in order and waits for each
    // app-broker response. Cancelling a running request only drops its answer.
    // A subsequent ping response proves that action has actually finished.
    if (!this.client) {
      throw new Error("The computer connection was lost before the previous action could be confirmed finished. This Mac remains reserved. After checking that the action has stopped, restart Moyai to restore computer access.")
    }
    try {
      await this.client.ping({ timeout: 5000 })
      this.unsettled = false
    } catch {
      throw new Error("The previous computer action has not been confirmed finished. This Mac remains reserved; wait before trying computer use again.")
    }
  }

  async call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
    signal.throwIfAborted()
    await this.drain()
    signal.throwIfAborted()
    if (name === "open_app") {
      await exec("/usr/bin/open", ["-a", String(args.app)], { env: this.env, timeout: 10000 })
      return { content: [{ type: "text", text: "Opened the app. Run get_app_state before acting." }] }
    }
    if (!this.client) {
      const client = new Client({ name: "moyai-local", version: "1" })
      const transport = new StdioClientTransport({ command: process.execPath, args: [this.command, "mcp"], env: this.env, stderr: "ignore" })
      this.transport = transport
      try { await client.connect(transport) } catch (error) { await transport.close(); this.transport = undefined; throw error }
      this.client = client
      client.onclose = () => { if (this.client === client) { this.client = undefined; this.transport = undefined } }
    }
    signal.throwIfAborted()
    // Do not release the desktop while a cancelled click is still in flight. The caller drains this operation on turn end.
    this.unsettled = true
    const result = await this.client.callTool({ name, arguments: args }, undefined, { timeout: 30000 }) as CallToolResult
    this.unsettled = false
    signal.throwIfAborted()
    return result
  }

  async close() {
    // Keep both the connection and the launcher's lease when a bounded barrier
    // cannot establish completion. A later call/end can retry the same FIFO.
    await this.drain()
    const client = this.client
    this.client = undefined
    this.transport = undefined
    if (!client) return
    await client.notification({ method: "notifications/turn-ended" }).catch(() => {})
    await client.close().catch(() => {})
    // The app broker is shared with other native clients. Never quit it or the user's browser.
  }
}

export interface ComputerLease { acquire(signal: AbortSignal): Promise<boolean>; release(): void }

/** The launcher owns the lease across its session runners and drops it when a runner exits. */
export class LauncherComputerLease implements ComputerLease {
  private owned = false
  async acquire(signal: AbortSignal) {
    signal.throwIfAborted()
    if (!process.connected || !process.send) throw new Error("Start local computer use through npm run moyai or npx @berriai/moyai.")
    if (this.owned) return true
    const requestId = randomUUID()
    return new Promise<boolean>((resolve, reject) => {
      let settled = false
      const finish = (error?: Error, granted = false) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        process.off("message", reply)
        process.off("disconnect", disconnected)
        signal.removeEventListener("abort", aborted)
        if (error) { this.release(); reject(error) }
        else { this.owned = granted; resolve(granted) }
      }
      const reply = (message: unknown) => {
        const value = message as { type?: string; requestId?: string; granted?: boolean }
        if (value?.type === "moyai:computer:lease" && value.requestId === requestId) finish(undefined, value.granted === true)
      }
      const disconnected = () => finish(new Error("The local Moyai launcher disconnected."))
      const aborted = () => finish(new Error("Computer action cancelled."))
      const timeout = setTimeout(() => finish(new Error("The local Moyai launcher did not answer.")), 5000)
      process.on("message", reply)
      process.once("disconnect", disconnected)
      signal.addEventListener("abort", aborted, { once: true })
      process.send!({ type: "moyai:computer:claim", requestId }, error => { if (error) finish(error) })
    })
  }
  release() {
    this.owned = false
    if (process.connected) process.send?.({ type: "moyai:computer:release" }, () => {})
  }
}

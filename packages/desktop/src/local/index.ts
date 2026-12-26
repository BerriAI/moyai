import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { app, dialog, powerMonitor, powerSaveBlocker, session, type BrowserWindow } from "electron"
import type { LocalSessionsResult } from "../../../shared/src/desktop"
import { SIGN_IN_COOKIES } from "../browser-sign-in"
import type { StateFile } from "../state"
import { ComputerConnection } from "./connection"
import { LocalRunners } from "./runners"

const refusals = {
  disabled: "An admin has not turned on local sessions for this Moyai.",
  "signed-out": "Sign in to Moyai again to use this computer.",
  offline: "Couldn’t connect this computer to Moyai. Check your connection and try again.",
  connecting: "Couldn’t connect this computer to Moyai. Check your connection and try again.",
} as const

async function computerName(): Promise<string> {
  if (process.platform === "darwin") {
    const name = await promisify(execFile)("scutil", ["--get", "ComputerName"]).then(({ stdout }) => stdout.trim(), () => "")
    if (name) return name.slice(0, 100)
  }
  return hostname().replace(/\.local$/, "").slice(0, 100) || "This computer"
}

/** Lets Moyai run sessions on this computer, once the person has agreed to it. */
export class LocalComputer {
  private current?: { origin: string; connection: ComputerConnection; runners: LocalRunners }
  private blocker?: number
  private readonly runtime = app.isPackaged ? join(process.resourcesPath, "runtime") : join(__dirname, "../runtime")
  private readonly root = process.env.MOYAI_DESKTOP_LOCAL_ROOT || join(homedir(), ".moyai")

  constructor(private readonly state: StateFile, private readonly window: () => BrowserWindow | undefined) {
    powerMonitor.on("resume", () => this.current?.connection.reconnect())
    // Signing out, or in as someone else, must not leave this computer with the account from before.
    session.defaultSession.cookies.on("changed", (_event, { name }) => {
      if (SIGN_IN_COOKIES.includes(name)) this.current?.connection.reconnect()
    })
  }

  get supported() { return existsSync(join(this.runtime, "bin", "moyai-runner")) && existsSync(join(this.runtime, "node_modules", ".moyai-runtime")) }

  get running() { return Boolean(this.current) }

  /** Connects to this server if the person allowed it before. Call it whenever the app reaches a signed-in page. */
  async refresh(origin: string | undefined) {
    if (this.current && this.current.origin !== origin) await this.stop()
    if (!origin || !this.supported || !this.state.current.localServers?.includes(origin)) return
    if (this.current) return this.current.connection.refresh()
    await this.start(origin)
  }

  async enable(origin: string): Promise<LocalSessionsResult> {
    if (!this.supported) return { ok: false, error: "This copy of the app can’t run sessions on your computer." }
    if (!this.state.current.localServers?.includes(origin)) {
      const options = {
        type: "question" as const, buttons: ["Allow", "Cancel"], defaultId: 0, cancelId: 1,
        message: `Let ${new URL(origin).host} run sessions on this computer?`,
        detail: "Sessions you start here can use your files, terminal and apps, like Claude Code or Codex would. Anyone signed in as you can start one, so keep your account secure.",
      }
      const window = this.window()
      const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options)
      if (response !== 0) return { ok: false }
      this.state.update({ localServers: [...this.state.current.localServers ?? [], origin] })
    }
    await this.refresh(origin)
    const connection = this.current?.connection
    const result = await connection?.settled() ?? "offline"
    return result === "online" ? { ok: true, computerId: connection!.computerId! } : { ok: false, error: refusals[result] }
  }

  async chooseFolder(): Promise<string | null> {
    const options = { properties: ["openDirectory" as const, "createDirectory" as const], defaultPath: homedir() }
    const window = this.window()
    const { canceled, filePaths } = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    return canceled ? null : filePaths[0] ?? null
  }

  private async start(origin: string) {
    if (!this.state.current.computerId) this.state.update({ computerId: randomUUID() })
    let connection: ComputerConnection
    const runners = new LocalRunners({
      runtime: this.runtime, root: this.root, home: homedir(), callbackUrl: () => connection.callbackUrl,
      onActive: active => this.stayAwake(active),
    })
    connection = new ComputerConnection({
      origin, runners,
      identity: async () => ({ computerId: this.state.current.computerId!, name: await computerName(), platform: process.platform, version: app.getVersion() }),
      cookies: async () => (await session.defaultSession.cookies.get({ url: origin })).map(({ name, value }) => `${name}=${value}`).join("; "),
    })
    // Set before anything is awaited, so stop() always finds it.
    const created = this.current = { origin, connection, runners }
    try {
      await connection.start()
    } catch (error) {
      console.warn("Could not start local sessions:", error instanceof Error ? error.message : error)
      // Start over next time.
      if (this.current === created) await this.stop()
    }
  }

  /** The screen can still turn off. Without this, a long task stops when the computer idles to sleep. */
  private stayAwake(active: boolean) {
    if (active) this.blocker ??= powerSaveBlocker.start("prevent-app-suspension")
    else if (this.blocker !== undefined) {
      powerSaveBlocker.stop(this.blocker)
      this.blocker = undefined
    }
  }

  async stop() {
    const current = this.current
    this.current = undefined
    current?.connection.close()
    await current?.runners.close()
    this.stayAwake(false)
  }
}

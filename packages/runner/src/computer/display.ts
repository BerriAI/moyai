import { type ChildProcess, execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { chromium, type BrowserContext, type Page } from "playwright-core"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { agentIsolation, isolatedHarness, signalIsolatedHarness } from "../agent-isolation.js"

const exec = promisify(execFile)
export const screen = { width: 1280, height: 800 }
export const resolution = `${screen.width}x${screen.height}`

// A desktop belongs to a runner binding, not to the short-lived ACP subprocess.
// Never give graphical apps the runner environment or checkpoint their profile.
export class Display {
  private readonly children = new Map<ChildProcess, boolean>()
  private browser?: BrowserContext
  private ocu?: Client
  private accessDir?: string
  readonly env: Record<string, string>

  private constructor(readonly dir: string, private readonly helpers: Set<number>) {
    this.env = {
      HOME: dir, PATH: process.env.PATH!, LANG: "C.UTF-8", DISPLAY: ":99",
      XAUTHORITY: join(dir, "Xauthority"), XDG_RUNTIME_DIR: dir,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${dir}/bus`, NO_AT_BRIDGE: "0", GTK_A11Y: "always",
    }
  }

  static async start(helpers = new Set<number>()) {
    const display = new Display(await mkdtemp(join(tmpdir(), "moyai-desktop-")), helpers)
    try {
      const { env } = display
      if (agentIsolation) {
        display.accessDir = await mkdtemp(join(tmpdir(), "moyai-display-access-"))
        await chmod(display.accessDir, 0o710)
        env.XAUTHORITY = join(display.accessDir, "Xauthority")
      }
      const auth = spawn("xauth", ["-q"], { env, stdio: ["pipe", "ignore", "ignore"] })
      auth.stdin.end(`add ${env.DISPLAY} . ${randomBytes(16).toString("hex")}\n`)
      if ((await once(auth, "exit"))[0] !== 0) throw new Error("Could not authorize the display")
      if (agentIsolation) {
        await chmod(env.XAUTHORITY, 0o640)
      }
      await display.launch("Xvfb", [env.DISPLAY, "-screen", "0", `${resolution}x24`, "-nolisten", "tcp", "-auth", env.XAUTHORITY])
      await display.launch("dbus-daemon", ["--session", "--nofork", `--address=${env.DBUS_SESSION_BUS_ADDRESS}`])
      if (agentIsolation) {
        env.AT_SPI_BUS_ADDRESS = `unix:path=${join(display.accessDir!, "a11y")}`
        const config = join(display.dir, "a11y.conf")
        await writeFile(config, `<busconfig>
          <include>/usr/share/defaults/at-spi2/accessibility.conf</include>
          <policy context="default"><allow user="moyai-agent"/></policy>
        </busconfig>`)
        await display.launch("dbus-daemon", ["--nofork", `--config-file=${config}`, `--address=${env.AT_SPI_BUS_ADDRESS}`])
      }
      const deadline = Date.now() + 5000
      while (!await display.run("xdpyinfo").then(() => true, () => false)) {
        if (Date.now() > deadline) throw new Error("Display not ready")
        await sleep(50)
      }
      await display.launch("openbox", ["--sm-disable"])
      await display.page()
      return display
    } catch (error) {
      await display.close()
      throw error
    }
  }

  private async launch(name: string, args: string[]) {
    await this.spawn(name, args, false, "ignore", this.helpers)
  }

  async launchAgentApp(name: string, args: string[], stderr: "ignore" | "inherit" = "ignore") {
    return this.spawn(name, args, agentIsolation, stderr)
  }

  private async spawn(name: string, args: string[], isolated: boolean, stderr: "ignore" | "inherit" = "ignore", helpers?: Set<number>) {
    const command = isolated ? isolatedHarness(name, args) : { executable: name, args }
    const child = spawn(command.executable, command.args, {
      env: isolated ? { ...this.env, DBUS_SESSION_BUS_ADDRESS: "disabled:" } : this.env,
      cwd: isolated ? "/" : this.dir, detached: true, stdio: ["ignore", "ignore", stderr],
    })
    this.children.set(child, isolated)
    child.once("close", () => this.children.delete(child))
    const pid = child.pid
    if (helpers && pid !== undefined) {
      helpers.add(pid)
      child.once("exit", () => helpers.delete(pid))
    }
    await once(child, "spawn")
    return child
  }

  async run(name: string, ...args: string[]) {
    return (await exec(name, args, { env: this.env, cwd: this.dir, timeout: 5000 })).stdout
  }

  // RFB clipboard exchange is disabled. Keep UTF-8 text off the command
  // line and relinquish the X clipboard as soon as the app has consumed it.
  async paste(text: string) {
    const clip = spawn("xclip", ["-quiet", "-selection", "clipboard", "-in"], {
      env: this.env, cwd: this.dir, stdio: ["pipe", "ignore", "pipe"], timeout: 3000,
    })
    const done = once(clip, "close")
    clip.stdin.on("error", () => clip.kill())
    clip.stdin.end(text)
    try {
      // Foreground xclip signals readiness once it owns the selection.
      const ready = await Promise.race([once(clip.stderr, "data").then(() => true), done.then(() => false)])
      if (!ready) throw new Error("Clipboard unavailable")
      await this.run("xdotool", "key", "--clearmodifiers", "ctrl+v")
      await sleep(200)
    } finally {
      clip.kill()
      await done
    }
  }

  async page(signal?: AbortSignal): Promise<Page> {
    signal?.throwIfAborted()
    if (!this.browser) {
      // Playwright owns a private pipe to the visible Chromium. No debug port.
      const context = await chromium.launchPersistentContext(join(this.dir, "chromium"), {
        executablePath: "/usr/bin/chromium", chromiumSandbox: true,
        headless: false, viewport: null, env: this.env,
        args: ["--start-maximized", "--disable-dev-shm-usage", "--disable-background-networking"],
        timeout: 15000,
      })
      context.setDefaultTimeout(5000)
      this.browser = context
      context.once("close", () => { if (this.browser === context) this.browser = undefined })
    }
    const pages = this.browser.pages()
    for (const page of pages) {
      signal?.throwIfAborted()
      if (await page.evaluate("document.visibilityState === 'visible'").catch(() => false)) return page
    }
    signal?.throwIfAborted()
    return pages.at(-1) ?? this.browser.newPage()
  }

  async native(name: string, args: Record<string, unknown>) {
    if (!this.ocu) {
      const client = new Client({ name: "moyai", version: "1" })
      await client.connect(new StdioClientTransport({ command: "ocu", args: ["mcp"], env: this.env, cwd: this.dir, stderr: "ignore" }))
      client.onclose = () => { if (this.ocu === client) this.ocu = undefined }
      this.ocu = client
    }
    return this.ocu.callTool({ name, arguments: args }, undefined, { timeout: 10000 })
  }

  async close() {
    await this.ocu?.close().catch(() => {})
    await this.browser?.close().catch(() => {})
    await Promise.all([...this.children].map(async ([child, isolated]) => {
      if (!child.pid || child.exitCode !== null || child.signalCode) return
      const stopped = once(child, "close")
      if (isolated) signalIsolatedHarness(child.pid, "SIGKILL")
      else try { process.kill(-child.pid, "SIGKILL") } catch { /* Already exited. */ }
      await stopped
    }))
    await rm(this.dir, { recursive: true, force: true })
    if (this.accessDir) await rm(this.accessDir, { recursive: true, force: true })
  }
}

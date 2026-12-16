import { type ChildProcess, execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { chromium, type BrowserContext, type Page } from "playwright-core"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const exec = promisify(execFile)
export const screen = { width: 1280, height: 800 }
export const resolution = `${screen.width}x${screen.height}`

// A desktop belongs to a runner binding, not to the short-lived ACP subprocess.
// Never give graphical apps the runner environment or checkpoint their profile.
export class Display {
  private readonly children = new Set<ChildProcess>()
  private browser?: BrowserContext
  private ocu?: Client
  private terminal?: ChildProcess
  readonly env: Record<string, string>

  private constructor(readonly dir: string, screenId: string) {
    this.env = {
      HOME: dir, PATH: process.env.PATH!, LANG: "C.UTF-8", DISPLAY: screenId,
      XAUTHORITY: join(dir, "Xauthority"), XDG_RUNTIME_DIR: dir,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${dir}/bus`, NO_AT_BRIDGE: "0", GTK_A11Y: "always",
    }
  }

  static async start(subscription?: { command: "claude" | "codex"; workspace: string }) {
    const display = new Display(await mkdtemp(join(tmpdir(), "moyai-desktop-")), subscription ? ":98" : ":99")
    try {
      const { env } = display
      const auth = spawn("xauth", ["-q"], { env, stdio: ["pipe", "ignore", "ignore"] })
      auth.stdin.end(`add ${env.DISPLAY} . ${randomBytes(16).toString("hex")}\n`)
      if ((await once(auth, "exit"))[0] !== 0) throw new Error("Could not authorize the display")
      await display.launch("Xvfb", [env.DISPLAY, "-screen", "0", `${resolution}x24`, "-nolisten", "tcp", "-auth", env.XAUTHORITY])
      await display.launch("dbus-daemon", ["--session", "--nofork", `--address=${env.DBUS_SESSION_BUS_ADDRESS}`])
      const deadline = Date.now() + 5000
      while (!await display.run("xdpyinfo").then(() => true, () => false)) {
        if (Date.now() > deadline) throw new Error("Display not ready")
        await sleep(50)
      }
      await display.launch("openbox", ["--sm-disable"])
      if (subscription) {
        // Keep both native sign-in and browser state outside the workspace checkpoint.
        env.BROWSER = "/usr/bin/chromium"
        // Codex requires its helper binaries to live outside its temporary directory.
        env.TMPDIR = join(display.dir, "tmp")
        await mkdir(env.TMPDIR)
        display.terminal = await display.launch("python3", [
          "-I", "/usr/local/lib/moyai-terminal.py",
          "-geometry", "120x36", "-fa", "Liberation Mono", "-fs", "12",
          "-bg", "black", "-fg", "white", "-xrm", "XTerm*VT100.translations: #override Ctrl <Key>v: insert-selection(CLIPBOARD)",
          "-e", "/usr/local/bin/" + subscription.command,
        ], subscription.workspace)
      } else {
        await display.page()
      }
      return display
    } catch (error) {
      await display.close()
      throw error
    }
  }

  async launch(name: string, args: string[], cwd = this.dir) {
    const child = spawn(name, args, { env: this.env, cwd, detached: true, stdio: "ignore" })
    this.children.add(child)
    child.once("close", () => this.children.delete(child))
    await once(child, "spawn")
    return child
  }

  onTerminalExit(close: () => void) {
    if (!this.terminal) return
    if (this.terminal.exitCode !== null || this.terminal.signalCode) close()
    else this.terminal.once("close", close)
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

  async page(): Promise<Page> {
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
      if (await page.evaluate("document.visibilityState === 'visible'").catch(() => false)) return page
    }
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
    // Let the supervisor reap the CLI and its browser before removing HOME.
    if (this.terminal && this.terminal.exitCode === null && !this.terminal.signalCode) {
      const stopped = once(this.terminal, "close")
      this.terminal.kill("SIGTERM")
      await stopped
    }
    await this.ocu?.close().catch(() => {})
    await this.browser?.close().catch(() => {})
    await Promise.all([...this.children].map(async child => {
      if (!child.pid || child.exitCode !== null || child.signalCode) return
      const stopped = once(child, "close")
      try { process.kill(-child.pid, "SIGKILL") } catch { /* Already exited. */ }
      await stopped
    }))
    // Native clients can finish writing their profile while X shuts down.
    await rm(this.dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

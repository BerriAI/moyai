import { type ChildProcess, execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { chromium, type BrowserContext, type Page } from "playwright-core"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import {
  agentIsolation, browserDownloads, browserExecutable, browserProfile, control, isolatedHarness, prepareBrowser,
  resetBrowser, resetSubscription, signalIsolatedHarness,
} from "../agent-isolation.js"

const exec = promisify(execFile)
const terminalArgs = [
  "-geometry", "120x36", "-fa", "Liberation Mono", "-fs", "12",
  "-bg", "black", "-fg", "white", "-xrm", "XTerm*VT100.translations: #override Ctrl <Key>v: insert-selection(CLIPBOARD)",
]
export const screen = { width: 1280, height: 800 }
const PAGE_PROBE_MS = 2000
export const resolution = `${screen.width}x${screen.height}`

async function removeStaleDisplayLock(display: string) {
  const id = display.slice(1)
  const lock = `/tmp/.X${id}-lock`
  const contents = await readFile(lock, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    return ""
  })
  const value = contents.trim()
  if (!/^\d+$/.test(value)) return
  const pid = Number(value)
  if (pid <= 0 || pid > 0x7fffffff) return
  try {
    process.kill(pid, 0)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "EPERM") return
    if (code !== "ESRCH") throw error
    await rm(`/tmp/.X11-unix/X${id}`, { force: true })
    await rm(lock, { force: true })
  }
}

// A desktop belongs to a runner binding, not to the short-lived ACP subprocess.
// Never give graphical apps the runner environment or checkpoint their profile.
export class Display {
  private readonly children = new Map<ChildProcess, boolean>()
  private browser?: BrowserContext
  private ocu?: Client
  private terminal?: ChildProcess
  private isolatedTerminal = false
  private accessDir?: string
  private isolatedBrowser = false
  readonly env: Record<string, string>

  private constructor(readonly dir: string, private readonly helpers: Set<number>, screenId: string) {
    this.env = {
      HOME: dir, PATH: process.env.PATH!, LANG: "C.UTF-8", DISPLAY: screenId,
      XAUTHORITY: join(dir, "Xauthority"), XDG_RUNTIME_DIR: dir,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${dir}/bus`, NO_AT_BRIDGE: "0", GTK_A11Y: "always",
    }
  }

  static async start(options: Set<number> | { command: "claude" | "codex"; workspace: string } = new Set<number>()) {
    const subscription = options instanceof Set ? undefined : options
    const helpers = options instanceof Set ? options : new Set<number>()
    const display = new Display(await mkdtemp(join(tmpdir(), "moyai-desktop-")), helpers, subscription ? ":98" : ":99")
    try {
      const { env } = display
      if (agentIsolation && !subscription) {
        display.accessDir = await mkdtemp(join(tmpdir(), "moyai-display-access-"))
        await chmod(display.accessDir, 0o710)
      }
      const auth = spawn("xauth", ["-q"], { env, stdio: ["pipe", "ignore", "ignore"] })
      auth.stdin.end(`add ${env.DISPLAY} . ${randomBytes(16).toString("hex")}\n`)
      if ((await once(auth, "exit"))[0] !== 0) throw new Error("Could not authorize the display")
      await removeStaleDisplayLock(env.DISPLAY)
      const xvfb = await display.launch("Xvfb", [
        // xhost exits at once. Keep its grant until the next client connects.
        env.DISPLAY, ...(agentIsolation ? ["-noreset"] : []), "-screen", "0", `${resolution}x24`, "-nolisten", "tcp", "-auth", env.XAUTHORITY,
      ])
      await display.launch("dbus-daemon", ["--session", "--nofork", `--address=${env.DBUS_SESSION_BUS_ADDRESS}`])
      if (agentIsolation && !subscription) {
        env.AT_SPI_BUS_ADDRESS = `unix:path=${join(display.accessDir!, "a11y")}`
        const config = join(display.dir, "a11y.conf")
        await writeFile(config, `<busconfig>
          <include>/usr/share/defaults/at-spi2/accessibility.conf</include>
          <policy context="default"><allow user="moyai-agent"/><allow user="moyai-browser"/></policy>
        </busconfig>`)
        await display.launch("dbus-daemon", ["--nofork", `--config-file=${config}`, `--address=${env.AT_SPI_BUS_ADDRESS}`])
      }
      await display.waitForXvfb(xvfb)
      await display.launch("openbox", ["--sm-disable"])
      // Name the accounts allowed on each desktop. A shared cookie would let
      // the subscription CLI drive the agent's desktop and its browser.
      if (agentIsolation && !subscription) {
        await display.run("xhost", "+si:localuser:moyai-agent", "+si:localuser:moyai-browser")
        display.isolatedBrowser = true
        await resetBrowser()
      }
      if (subscription && agentIsolation) {
        // The CLI runs model-driven commands. Give it its own UID and home so it
        // cannot read the runner, and the agent cannot read its sign-in.
        await display.resetTerminal()
        await display.run("xhost", "+si:localuser:moyai-subscription")
        display.isolatedTerminal = true
        env.BROWSER = "/usr/bin/chromium"
        display.terminal = await display.launch(control, ["subscription", "exec", "/usr/bin/python3",
          "-I", "/usr/local/lib/moyai-terminal.py", ...terminalArgs, "-e", "/usr/local/bin/" + subscription.command,
        ], subscription.workspace)
      } else if (subscription) {
        // Keep both native sign-in and browser state outside the workspace checkpoint.
        env.BROWSER = "/usr/bin/chromium"
        // Codex requires its helper binaries to live outside its temporary directory.
        env.TMPDIR = join(display.dir, "tmp")
        await mkdir(env.TMPDIR)
        display.terminal = await display.launch("python3", [
          "-I", "/usr/local/lib/moyai-terminal.py", ...terminalArgs, "-e", "/usr/local/bin/" + subscription.command,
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

  private async waitForXvfb(child: ChildProcess) {
    const exit = new AbortController()
    const onExit = () => {
      const reason = child.signalCode ? `signal ${child.signalCode}` : `code ${child.exitCode}`
      exit.abort(new Error(`Xvfb exited before the display was ready (exit ${reason}).`))
    }
    child.once("exit", onExit)
    if (child.exitCode !== null || child.signalCode) onExit()
    const deadline = Date.now() + 10_000
    try {
      while (Date.now() < deadline) {
        exit.signal.throwIfAborted()
        const ready = await exec("xdpyinfo", [], {
          env: this.env, cwd: this.dir, timeout: Math.max(1, Math.min(5000, deadline - Date.now())), signal: exit.signal,
        }).then(() => true, () => false)
        exit.signal.throwIfAborted()
        if (ready) return
        await sleep(50, undefined, { signal: exit.signal })
      }
      throw new Error("Display not ready")
    } catch (error) {
      exit.signal.throwIfAborted()
      throw error
    } finally {
      child.off("exit", onExit)
    }
  }

  private async resetTerminal() {
    await resetSubscription()
  }

  private async launch(name: string, args: string[], cwd = this.dir) {
    return this.spawn(name, args, false, "ignore", this.helpers, cwd)
  }

  async launchAgentApp(name: string, args: string[], stderr: "ignore" | "inherit" = "ignore") {
    return this.spawn(name, args, agentIsolation, stderr)
  }

  private async spawn(name: string, args: string[], isolated: boolean, stderr: "ignore" | "inherit" = "ignore", helpers?: Set<number>, cwd = this.dir) {
    const command = isolated ? isolatedHarness(name, args) : { executable: name, args }
    const child = spawn(command.executable, command.args, {
      env: isolated ? { ...this.env, DBUS_SESSION_BUS_ADDRESS: "disabled:" } : this.env,
      cwd: isolated ? "/" : cwd, detached: true, stdio: ["ignore", "ignore", stderr],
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

  async page(signal?: AbortSignal): Promise<Page> {
    signal?.throwIfAborted()
    if (!this.browser) {
      // Playwright owns a private pipe to the visible Chromium. No debug port.
      // The agent drives this browser. Run it under its own UID, so a page it
      // opens never reads the runner's files or starts a program as the runner.
      if (this.isolatedBrowser) await prepareBrowser()
      const context = await chromium.launchPersistentContext(this.isolatedBrowser ? browserProfile : join(this.dir, "chromium"), {
        executablePath: this.isolatedBrowser ? browserExecutable : "/usr/bin/chromium", chromiumSandbox: true,
        ...(this.isolatedBrowser && { downloadsPath: browserDownloads }),
        headless: false, viewport: null, env: this.env,
        args: ["--start-maximized", "--disable-dev-shm-usage", "--disable-background-networking"],
        timeout: 15000,
      })
      context.setDefaultTimeout(5000)
      this.browser = context
      context.once("close", () => { if (this.browser === context) this.browser = undefined })
    }
    const pages = this.browser.pages()
    let stalled: Page | undefined
    for (const page of pages) {
      signal?.throwIfAborted()
      // A page that cannot run script never answers. Bound the probe so the call can still reach that page.
      const probe = new AbortController()
      const visible = await Promise.race([
        page.evaluate("document.visibilityState === 'visible'").catch(() => false),
        sleep(PAGE_PROBE_MS, undefined, { signal: probe.signal }).catch(() => undefined),
      ])
      probe.abort()
      if (visible) return page
      if (visible === undefined) stalled ??= page
    }
    signal?.throwIfAborted()
    return stalled ?? pages.at(-1) ?? this.browser.newPage()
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
    let failure: unknown
    // Let the supervisor reap the CLI and its browser before removing HOME.
    if (this.isolatedTerminal) {
      // The runner cannot signal another UID. The helper stops every process and clears the home.
      const running = this.terminal && this.terminal.exitCode === null && !this.terminal.signalCode
      const stopped = running ? once(this.terminal!, "close") : undefined
      try {
        await this.resetTerminal()
        await stopped
      } catch (error) {
        failure = error
        // The runner cannot signal this UID, so never wait on the terminal
        // below. The next session resets the account again.
        if (this.terminal) this.children.delete(this.terminal)
      }
    } else if (this.terminal && this.terminal.exitCode === null && !this.terminal.signalCode) {
      const stopped = once(this.terminal, "close")
      this.terminal.kill("SIGTERM")
      await stopped
    }
    await this.ocu?.close().catch(() => {})
    const browserClosed = this.browser?.close().catch(() => {})
    if (this.isolatedBrowser) {
      // The runner cannot signal the browser's UID. Give it a moment to exit, then stop everything it started.
      await Promise.race([browserClosed, sleep(5000, undefined, { ref: false })])
      await resetBrowser().catch(error => { failure ??= error })
    } else await browserClosed
    await Promise.all([...this.children].map(async ([child, isolated]) => {
      const pid = child.pid
      if (!pid || child.exitCode !== null || child.signalCode) return
      const signalGroup = (signal: "SIGTERM" | "SIGKILL") => {
        if (isolated) signalIsolatedHarness(pid, signal)
        else try { process.kill(-pid, signal) } catch { /* Already exited. */ }
      }
      const stopped = once(child, "close")
      signalGroup("SIGTERM")
      await Promise.race([stopped, sleep(500, undefined, { ref: false })])
      if (child.exitCode === null && !child.signalCode) signalGroup("SIGKILL")
      await stopped
    }))
    // Native clients can finish writing their profile while X shuts down.
    await rm(this.dir, { recursive: true, force: true, maxRetries: 5 })
    if (this.accessDir) await rm(this.accessDir, { recursive: true, force: true })
    if (failure) throw failure
  }
}

import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createWriteStream, existsSync } from "node:fs"
import { lstat, mkdir, rm, stat } from "node:fs/promises"
import { connect } from "node:net"
import { delimiter, join } from "node:path"
import type { Duplex } from "node:stream"
import type { LocalRunnerTarget } from "../../../shared/src/local-sessions"
import { shellEnvironment } from "./environment"

const START_MS = 30_000
const STOP_MS = 5_000
/** A runner with no connections and no work is stopped after this long. The next message starts it again. */
const IDLE_MS = 2 * 60 * 60_000
const SWEEP_MS = 5 * 60_000
const ACCESS_KEY_HEADER = "x-moyai-runner-key"
/** Open Computer Use, started directly rather than through its launcher, which needs a global install. */
const COMPUTER_USE: Record<string, string> = {
  "darwin-arm64": "Open Computer Use.app/Contents/MacOS/OpenComputerUse", "darwin-x64": "Open Computer Use.app/Contents/MacOS/OpenComputerUse",
  "linux-x64": "linux/amd64/open-computer-use", "linux-arm64": "linux/arm64/open-computer-use",
}
const SANDBOX_ID = /^local-[\w-]{1,80}$/

interface Runner { process: ChildProcess; port: number; accessKey: string; streams: number; lastUsed: number; stopping?: Promise<void> }

export interface RunnersOptions {
  /** Holds the runner, the harnesses and Node.js. See runtime/prepare.mjs. */
  runtime: string
  /** The runners' own files, one folder per session. Never a person's folder. */
  root: string
  home: string
  callbackUrl: () => string
  /** Whether any session is connected, so the computer can stay awake while it works. */
  onActive?: (active: boolean) => void
}

/** Runs one runner process for each local session, and starts them only when they are needed. */
export class LocalRunners {
  private readonly runners = new Map<string, Promise<Runner>>()
  private readonly sweep = setInterval(() => void this.stopIdle(), SWEEP_MS)
  /** Deleted sessions. A request that was already waiting must not bring one back. */
  private readonly released = new Set<string>()
  private streams = 0
  /** The runner whose session is using the screen. The others wait for its turn to end. */
  private atScreen?: ChildProcess
  private closed = false

  constructor(private readonly options: RunnersOptions) { this.sweep.unref() }

  /** Connects a stream from Moyai to the session's runner. */
  async serve(target: LocalRunnerTarget, stream: Duplex): Promise<void> {
    let runner: Runner
    try {
      runner = await this.ensure(target, stream)
    } catch (error) {
      // Moyai speaks HTTP on this stream, so answer in kind. The person sees why instead of a dropped connection.
      const body = JSON.stringify({ error: error instanceof Error ? error.message : "Could not start this session on your computer." })
      stream.end(`HTTP/1.1 503 Service Unavailable\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`)
      return
    }
    // The connection may have dropped while the runner started.
    if (stream.destroyed) return
    const socket = connect(runner.port, "127.0.0.1")
    this.count(runner, 1)
    let open = true
    const close = () => {
      socket.destroy()
      stream.destroy()
      if (open) this.count(runner, -1)
      open = false
    }
    for (const end of [socket, stream]) end.on("error", close).once("close", close)
    socket.pipe(stream).pipe(socket)
  }

  private count(runner: Runner, change: number) {
    runner.streams += change
    runner.lastUsed = Date.now()
    const before = this.streams > 0
    this.streams += change
    if (before !== this.streams > 0) this.options.onActive?.(this.streams > 0)
  }

  private async ensure(target: LocalRunnerTarget, stream: Duplex): Promise<Runner> {
    if (this.closed) throw new Error("The Moyai app on your computer is closing.")
    if (this.released.has(target.sandboxId)) throw new Error("This session was deleted.")
    const current = this.runners.get(target.sandboxId)
    if (current) {
      const runner = await current.catch(() => undefined)
      if (runner && !runner.stopping && runner.accessKey === target.accessKey) {
        runner.lastUsed = Date.now()
        return runner
      }
      // It is stopping, or the server changed its secret, for example a development server that restarted.
      await this.stop(target.sandboxId, current)
      // Nobody is waiting any more, and someone else may have signed in since.
      if (stream.destroyed) throw new Error("The connection closed.")
      return this.ensure(target, stream)
    }
    const started = this.start(target)
    this.runners.set(target.sandboxId, started)
    started.catch(() => { if (this.runners.get(target.sandboxId) === started) this.runners.delete(target.sandboxId) })
    return started
  }

  private workspace(sandboxId: string) {
    if (!SANDBOX_ID.test(sandboxId)) throw new Error("Invalid session")
    return join(this.options.root, "sessions", sandboxId)
  }

  private async start({ sandboxId, folder, accessKey }: LocalRunnerTarget): Promise<Runner> {
    const project = folder ?? this.options.home
    if (!(await stat(project).catch(() => undefined))?.isDirectory()) throw new Error(`${project} is no longer a folder on this computer.`)
    const workspace = this.workspace(sandboxId), logs = join(this.options.root, "logs")
    await mkdir(logs, { recursive: true, mode: 0o700 })
    const shell = await shellEnvironment()
    const bin = join(this.options.runtime, "bin")
    const computer = join(this.options.runtime, "node_modules/open-computer-use/dist", COMPUTER_USE[`${process.platform}-${process.arch}`] ?? "none")
    const child = spawn(join(bin, "moyai-runner"), [], {
      cwd: this.options.root, stdio: ["pipe", "pipe", "pipe", "ipc"],
      env: {
        ...shell, HOME: this.options.home, PATH: [bin, shell.PATH ?? "/usr/bin:/bin"].join(delimiter),
        PORT: "0", HOST: "127.0.0.1", MOYAI_PROJECT_DIR: project, MOYAI_WORKSPACE_DIR: workspace, MOYAI_RUNNER_ACCESS_KEY: accessKey,
        MOYAI_INTERNAL_URL: this.options.callbackUrl(), OPENSANDBOX_ID: sandboxId,
        MOYAI_CODEX_BUILTIN_CATALOG: join(this.options.runtime, "codex-models.json"),
        ...(existsSync(computer) && { MOYAI_LOCAL_COMPUTER: computer }),
      },
    }) as ChildProcessWithoutNullStreams
    child.on("message", message => {
      if (message === "computer:acquire") {
        this.atScreen ??= child
        child.send({ computer: this.atScreen === child }, () => {})
      } else if (message === "computer:release") this.freeScreen(child)
    })
    child.once("exit", () => this.freeScreen(child))
    const log = createWriteStream(join(logs, `${sandboxId}.log`), { mode: 0o600 })
    log.on("error", () => {})
    child.stdout.pipe(log, { end: false })
    child.stderr.pipe(log, { end: false })
    child.once("error", () => log.end()).once("close", () => log.end())
    const port = await new Promise<number>((resolve, reject) => {
      let output = "", errors = ""
      const timer = setTimeout(() => fail("The session took too long to start on this computer."), START_MS)
      const fail = (message: string) => { clearTimeout(timer); child.kill("SIGKILL"); reject(new Error(message)) }
      child.once("error", error => fail(`Could not start the session on this computer: ${error.message}`))
      child.stderr.on("data", chunk => { errors = (errors + chunk).slice(-4000) })
      child.stdout.on("data", chunk => {
        output = (output + chunk).slice(-4000)
        const address = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(output)
        if (!address) return
        clearTimeout(timer)
        resolve(Number(address[1]))
      })
      child.once("exit", () => fail(/^(?:\w*Error): (.+)$/m.exec(errors)?.[1] ?? "The session could not start on this computer."))
    })
    const runner: Runner = { process: child, port, accessKey, streams: 0, lastUsed: Date.now() }
    child.once("exit", () => {
      const current = this.runners.get(sandboxId)
      void current?.then(live => { if (live === runner && this.runners.get(sandboxId) === current) this.runners.delete(sandboxId) }, () => {})
    })
    return runner
  }

  private freeScreen(child: ChildProcess) {
    if (this.atScreen === child) this.atScreen = undefined
  }

  /** Stops one particular runner, never the one that replaced it. */
  private async stop(sandboxId: string, started = this.runners.get(sandboxId)) {
    const runner = await started?.catch(() => undefined)
    if (runner) await (runner.stopping ??= this.kill(runner.process))
    if (this.runners.get(sandboxId) === started) this.runners.delete(sandboxId)
  }

  private async kill(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => child.kill("SIGKILL"), STOP_MS)
      child.once("exit", () => { clearTimeout(timer); resolve() })
      // It stops its harness before it exits.
      child.kill("SIGTERM")
    })
  }

  /** The session was deleted. Removes the runner's own folder for it and nothing else. */
  async release(sandboxId: string) {
    const workspace = this.workspace(sandboxId)
    this.released.add(sandboxId)
    await this.stop(sandboxId)
    // A link here would not be a folder this app made.
    if ((await lstat(workspace).catch(() => undefined))?.isDirectory()) await rm(workspace, { recursive: true, force: true })
    await rm(join(this.options.root, "logs", `${sandboxId}.log`), { force: true })
  }

  private async stopIdle() {
    for (const [sandboxId, started] of this.runners) {
      const runner = await started.catch(() => undefined)
      if (!runner || runner.streams || Date.now() - runner.lastUsed < IDLE_MS) continue
      const { lastUsed } = runner
      const activity = await fetch(`http://127.0.0.1:${runner.port}/activity`, {
        headers: { [ACCESS_KEY_HEADER]: runner.accessKey, "x-moyai-runner-sandbox-id": sandboxId }, signal: AbortSignal.timeout(5000),
      }).then(response => response.json() as Promise<{ canRelease?: boolean }>).catch(() => undefined)
      // A message may have arrived while this asked.
      if (activity?.canRelease && runner.lastUsed === lastUsed) await this.stop(sandboxId, started)
    }
  }

  async stopAll() {
    await Promise.all([...this.runners.keys()].map(id => this.stop(id)))
  }

  async close() {
    this.closed = true
    clearInterval(this.sweep)
    await this.stopAll()
    // macOS starts the part that has the permissions by itself, so it would outlive the app.
    if (process.platform === "darwin") {
      const program = join(this.options.runtime, "node_modules/open-computer-use/dist").replace(/[^\w/ -]/g, "\\$&")
      await new Promise<void>(done => { execFile("pkill", ["-f", program], () => done()) })
    }
  }
}

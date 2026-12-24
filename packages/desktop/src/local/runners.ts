import { spawn, type ChildProcess } from "node:child_process"
import { createWriteStream } from "node:fs"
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
const SANDBOX_ID = /^local-[\w-]{1,80}$/

interface Runner { process: ChildProcess; port: number; accessKey: string; streams: number; lastUsed: number }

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
  private streams = 0

  constructor(private readonly options: RunnersOptions) { this.sweep.unref() }

  /** Connects a stream from Moyai to the session's runner. */
  async serve(target: LocalRunnerTarget, stream: Duplex): Promise<void> {
    let runner: Runner
    try {
      runner = await this.ensure(target)
    } catch (error) {
      // Moyai speaks HTTP on this stream, so answer in kind. The person sees why instead of a dropped connection.
      const body = JSON.stringify({ error: error instanceof Error ? error.message : "Could not start this session on your computer." })
      stream.end(`HTTP/1.1 503 Service Unavailable\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`)
      return
    }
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

  private async ensure(target: LocalRunnerTarget): Promise<Runner> {
    const current = this.runners.get(target.sandboxId)
    if (current) {
      const runner = await current.catch(() => undefined)
      if (runner?.accessKey === target.accessKey) return runner
      // The server changed its secret, for example a development server that restarted.
      if (this.runners.get(target.sandboxId) === current) await this.stop(target.sandboxId)
      return this.ensure(target)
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
    const child = spawn(join(bin, "moyai-runner"), [], {
      cwd: this.options.root, stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...shell, HOME: this.options.home, PATH: [bin, shell.PATH ?? "/usr/bin:/bin"].join(delimiter),
        PORT: "0", HOST: "127.0.0.1", MOYAI_PROJECT_DIR: project, MOYAI_WORKSPACE_DIR: workspace, MOYAI_RUNNER_ACCESS_KEY: accessKey,
        MOYAI_INTERNAL_URL: this.options.callbackUrl(), OPENSANDBOX_ID: sandboxId,
        MOYAI_CODEX_BUILTIN_CATALOG: join(this.options.runtime, "codex-models.json"),
      },
    })
    const log = createWriteStream(join(logs, `${sandboxId}.log`), { mode: 0o600 })
    log.on("error", () => {})
    child.stdout.pipe(log, { end: false })
    child.stderr.pipe(log, { end: false })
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
      log.end()
      const current = this.runners.get(sandboxId)
      void current?.then(live => { if (live === runner && this.runners.get(sandboxId) === current) this.runners.delete(sandboxId) }, () => {})
    })
    return runner
  }

  private async stop(sandboxId: string) {
    const runner = await this.runners.get(sandboxId)?.catch(() => undefined)
    this.runners.delete(sandboxId)
    const child = runner?.process
    if (!child || child.exitCode !== null || child.signalCode !== null) return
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
    await this.stop(sandboxId)
    // A link here would not be a folder this app made.
    if ((await lstat(workspace).catch(() => undefined))?.isDirectory()) await rm(workspace, { recursive: true, force: true })
    await rm(join(this.options.root, "logs", `${sandboxId}.log`), { force: true })
  }

  private async stopIdle() {
    for (const [sandboxId, started] of this.runners) {
      const runner = await started.catch(() => undefined)
      if (!runner || runner.streams || Date.now() - runner.lastUsed < IDLE_MS) continue
      const activity = await fetch(`http://127.0.0.1:${runner.port}/activity`, {
        headers: { [ACCESS_KEY_HEADER]: runner.accessKey, "x-moyai-runner-sandbox-id": sandboxId }, signal: AbortSignal.timeout(5000),
      }).then(response => response.json() as Promise<{ canRelease?: boolean }>).catch(() => undefined)
      if (activity?.canRelease) await this.stop(sandboxId)
    }
  }

  async close() {
    clearInterval(this.sweep)
    await Promise.all([...this.runners.keys()].map(id => this.stop(id)))
  }
}

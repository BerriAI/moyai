import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import { ComputerLease } from "./computer-lease.mjs"

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

// Everything in a runner's environment is readable by the agent it runs. The person's own settings pass through,
// but server settings do not: many are secrets, so only the ones a runner reads are named.
const SERVER_SETTING = /^(MOYAI|LITELLM|OPENSANDBOX|TEAMS_APP|GITHUB_APP|GITHUB_USER_APP|SLACK_CLIENT|SLACK_SIGNING)_|^(ANTHROPIC_API_KEY|OPENAI_API_KEY|DATABASE_URL)$/
const RUNNER_SETTING = /^MOYAI_(INTERNAL_URL|PUBLIC_URL|ALLOWED_GATEWAY_HOSTS|ALLOWED_CHECKPOINT_ORIGINS|HANDOFF_TIMEOUT_MS|COMPUTER_ENABLED|CODEX_BUILTIN_CATALOG|ACP_[A-Z_]+)$/

/**
 * Local stand-in for the cluster sandbox controller. A session's sandbox is
 * its folder under `sessions/`, served by a runner process that is started on
 * demand. The folder keeps its path and outlives the runner, so a session
 * picks up where it left off after its runner, or Moyai itself, restarts.
 */
export class LocalSandboxes {
  #runners = new Map()
  #children = new Set()
  #computer = new ComputerLease()

  /** `quiet` keeps runner warnings off a terminal that an app is drawing on. */
  constructor(runner, home, quiet = false) {
    this.runner = runner
    this.quiet = quiet
    this.sessions = join(home, "sessions")
  }

  #start(sandboxId) {
    const starting = (async () => {
      const dir = join(this.sessions, sandboxId.slice("local-".length, sandboxId.lastIndexOf(".")))
      mkdirSync(dir, { recursive: true })
      const port = await freePort()
      const endpoint = `http://127.0.0.1:${port}`
      // Anyone on this computer can open the port. Only requests with this runner's own key are answered.
      const key = randomBytes(32).toString("hex")
      const headers = { "x-moyai-local-key": key }
      const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !SERVER_SETTING.test(name) || RUNNER_SETTING.test(name)))
      const child = spawn(process.execPath, [this.runner], {
        env: { ...inherited, PORT: String(port), HOST: "127.0.0.1", MOYAI_WORKSPACE_DIR: dir, MOYAI_RUNNER_LOCAL: "true", MOYAI_RUNNER_LOCAL_KEY: key },
        stdio: ["ignore", "ignore", this.quiet ? "ignore" : "inherit", "ipc"],
      })
      this.#computer.attach(child)
      this.#children.add(child)
      child.once("exit", () => {
        this.#children.delete(child)
        if (this.#runners.get(sandboxId) === starting) this.#runners.delete(sandboxId)
      })
      const ready = (async () => {
        const deadline = Date.now() + 30_000
        const healthy = () => fetch(`${endpoint}/health`, { headers, signal: AbortSignal.timeout(1000) }).then(response => response.ok, () => false)
        while (!await healthy()) {
          if (!this.#children.has(child)) throw new Error(`Sandbox runner exited (${child.exitCode ?? child.signalCode})`)
          if (Date.now() > deadline) {
            child.kill("SIGKILL")
            throw new Error("Sandbox runner did not start within 30 seconds")
          }
          await new Promise(resolve => setTimeout(resolve, 25))
        }
        return { endpoint, headers, child }
      })()
      ready.catch(() => {})
      return { child, ready }
    })()
    this.#runners.set(sandboxId, starting)
    return starting.then(({ ready }) => ready)
  }

  async allocate(sessionId) {
    const sandboxId = `local-${sessionId}.${Date.now().toString(36)}`
    const { endpoint, headers } = await this.#start(sandboxId)
    return { sandboxId, endpoint, headers, fromWarmPool: false, profile: "portable" }
  }

  async connect(sandboxId) {
    const running = this.#runners.get(sandboxId)
    const { endpoint, headers } = await (running ? running.then(({ ready }) => ready) : this.#start(sandboxId))
    return { endpoint, headers }
  }

  async release(sandboxId) {
    const running = this.#runners.get(sandboxId)
    this.#runners.delete(sandboxId)
    ;(await running)?.child.kill()
  }

  async checkActivity(endpoint, headers) {
    const response = await fetch(`${endpoint}/activity`, { headers, signal: AbortSignal.timeout(3000) })
    if (!response.ok) throw new Error(`Activity probe failed (${response.status})`)
    return response.json()
  }

  status() {
    const boundActive = this.#runners.size
    return { provider: "warm-endpoints", profile: "portable", warmAvailable: 0, boundActive, totalCapacity: boundActive }
  }

  /** Signals every runner at once, for when the process is already exiting. */
  kill() {
    this.#computer.close()
    for (const child of this.#children) child.kill()
  }

  /** Stops every runner and waits for each to exit. */
  async close() {
    this.#computer.close()
    const runners = [...this.#runners.values()]
    this.#runners.clear()
    await Promise.all(runners.map(async starting => {
      const { child } = await starting
      if (child.exitCode !== null || child.signalCode) return
      const exit = new Promise(resolve => child.once("exit", resolve))
      child.kill()
      setTimeout(() => child.kill("SIGKILL"), 5000).unref()
      await exit
    }))
  }
}

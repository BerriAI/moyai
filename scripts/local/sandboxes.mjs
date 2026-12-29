import { spawn } from "node:child_process"
import { mkdirSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

// What only the server needs. Everything in a runner's environment is readable by the agent it runs.
const SERVER_ONLY = new Set([
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "LITELLM_API_KEY", "LITELLM_API_BASE", "LITELLM_API_URL", "DATABASE_URL",
  "GITHUB_APP_PRIVATE_KEY", "GITHUB_USER_APP_CLIENT_SECRET", "MOYAI_AUTH_PROXY_SECRET", "MOYAI_RUNNER_BIND_PRIVATE_KEY", "MOYAI_SESSION_SECRET",
  "MOYAI_SSO_CLIENT_SECRET", "MOYAI_WEBHOOK_SECRET", "OPENSANDBOX_API_KEY", "SLACK_CLIENT_SECRET", "SLACK_SIGNING_SECRET", "TEAMS_APP_PASSWORD",
])

/**
 * Local stand-in for the cluster sandbox controller. A session's sandbox is
 * its folder under `sessions/`, served by a runner process that is started on
 * demand. The folder keeps its path and outlives the runner, so a session
 * picks up where it left off after its runner, or Moyai itself, restarts.
 */
export class LocalSandboxes {
  #runners = new Map()
  #children = new Set()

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
      const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !SERVER_ONLY.has(name)))
      const child = spawn(process.execPath, [this.runner], {
        env: { ...inherited, PORT: String(port), HOST: "127.0.0.1", MOYAI_WORKSPACE_DIR: dir, MOYAI_RUNNER_LOCAL: "true" },
        stdio: ["ignore", "ignore", this.quiet ? "ignore" : "inherit"],
      })
      this.#children.add(child)
      child.once("exit", () => {
        this.#children.delete(child)
        if (this.#runners.get(sandboxId) === starting) this.#runners.delete(sandboxId)
      })
      const ready = (async () => {
        const deadline = Date.now() + 30_000
        const healthy = () => fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(1000) }).then(response => response.ok, () => false)
        while (!await healthy()) {
          if (!this.#children.has(child)) throw new Error(`Sandbox runner exited (${child.exitCode ?? child.signalCode})`)
          if (Date.now() > deadline) {
            child.kill("SIGKILL")
            throw new Error("Sandbox runner did not start within 30 seconds")
          }
          await new Promise(resolve => setTimeout(resolve, 25))
        }
        return { endpoint, child }
      })()
      ready.catch(() => {})
      return { child, ready }
    })()
    this.#runners.set(sandboxId, starting)
    return starting.then(({ ready }) => ready)
  }

  async allocate(sessionId) {
    const sandboxId = `local-${sessionId}.${Date.now().toString(36)}`
    const { endpoint } = await this.#start(sandboxId)
    return { sandboxId, endpoint, fromWarmPool: false, profile: "portable" }
  }

  async connect(sandboxId) {
    const running = this.#runners.get(sandboxId)
    const { endpoint } = await (running ? running.then(({ ready }) => ready) : this.#start(sandboxId))
    return { endpoint }
  }

  async release(sandboxId) {
    const running = this.#runners.get(sandboxId)
    this.#runners.delete(sandboxId)
    ;(await running)?.child.kill()
  }

  async checkActivity(endpoint) {
    const response = await fetch(`${endpoint}/activity`, { signal: AbortSignal.timeout(3000) })
    if (!response.ok) throw new Error(`Activity probe failed (${response.status})`)
    return response.json()
  }

  status() {
    const boundActive = this.#runners.size
    return { provider: "warm-endpoints", profile: "portable", warmAvailable: 0, boundActive, totalCapacity: boundActive }
  }

  /** Signals every runner at once, for when the process is already exiting. */
  kill() {
    for (const child of this.#children) child.kill()
  }

  /** Stops every runner and waits for each to exit. */
  async close() {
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

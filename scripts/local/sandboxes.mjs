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

/**
 * Local stand-in for the cluster sandbox controller. A session's sandbox is
 * its folder under `sessions/`, served by a runner process that is started on
 * demand. The folder keeps its path and outlives the runner, so a session
 * picks up where it left off after its runner, or Moyai itself, restarts.
 */
export class LocalSandboxes {
  #runners = new Map()

  constructor(runner, home) {
    this.runner = runner
    this.sessions = join(home, "sessions")
  }

  #start(sandboxId) {
    const starting = (async () => {
      const dir = join(this.sessions, sandboxId.slice("local-".length, sandboxId.lastIndexOf(".")))
      mkdirSync(dir, { recursive: true })
      const port = await freePort()
      const endpoint = `http://127.0.0.1:${port}`
      const child = spawn(process.execPath, [this.runner], {
        env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", MOYAI_WORKSPACE_DIR: dir },
        stdio: ["ignore", "ignore", "inherit"],
      })
      const exited = new Promise((_, reject) => child.once("exit", code => {
        if (this.#runners.get(sandboxId) === starting) this.#runners.delete(sandboxId)
        reject(new Error(`Sandbox runner exited (${code})`))
      }))
      exited.catch(() => {})
      const ready = async () => {
        while (!await fetch(`${endpoint}/health`).then(response => response.ok, () => false)) {
          await new Promise(resolve => setTimeout(resolve, 25))
        }
        return { endpoint, child }
      }
      return { child, ready: Promise.race([ready(), exited]) }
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

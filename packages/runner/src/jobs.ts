import { spawn } from "node:child_process"
import { existsSync, lstatSync, openSync, closeSync, appendFileSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import type { ManagedJob } from "@moyai/shared"
import type { ActivityTracker } from "./activity.js"

interface StoredJob {
  name: string
  command: string
  cwd: string
  wanted: boolean
  restarts: number
  keepAwake: boolean
}

interface RuntimeJob extends StoredJob {
  state: ManagedJob["state"]
  pid?: number
  exitCode?: number
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/

function findScopedPids(scope: string): number[] {
  try {
    return readdirSync("/proc")
      .filter((entry) => /^\d+$/.test(entry))
      .map(Number)
      .filter((pid) => {
        if (pid === process.pid) return false
        try {
          const raw = readFileSync(`/proc/${pid}/environ`, "utf8")
          const parts = raw.split("\0")
          return parts.includes(`MOYAI_SCOPE=${scope}`) || parts.includes(`FACTORY_SCOPE=${scope}`)
        } catch {
          return false
        }
      })
  } catch {
    return []
  }
}

async function stopScopedProcesses(scope: string, fallbackPid?: number): Promise<void> {
  const signalAll = (sig: NodeJS.Signals) => {
    const pids = findScopedPids(scope)
    if (pids.length === 0 && fallbackPid) {
      try { process.kill(-fallbackPid, sig) } catch {}
      try { process.kill(fallbackPid, sig) } catch {}
      return
    }
    for (const pid of pids) {
      try { process.kill(pid, sig) } catch {}
    }
  }
  signalAll("SIGTERM")
  for (let waited = 0; waited < 3000; waited += 150) {
    if (findScopedPids(scope).length === 0) break
    await new Promise((r) => setTimeout(r, 150))
  }
  signalAll("SIGKILL")
}

export class JobManager {
  private readonly jobs = new Map<string, RuntimeJob>()
  private readonly stateDir: string
  private readonly jobsDir: string
  private readonly jobsFile: string

  constructor(
    private readonly workspaceDir: string,
    private readonly activity: ActivityTracker,
  ) {
    this.stateDir = join(workspaceDir, ".moyai")
    this.jobsDir = join(this.stateDir, "jobs")
    this.jobsFile = join(this.stateDir, "jobs.json")
    this.loadFromDisk()
  }

  private loadFromDisk(): void {
    this.jobs.clear()
    if (!existsSync(this.jobsFile)) return
    try {
      const parsed = JSON.parse(readFileSync(this.jobsFile, "utf8")) as StoredJob[]
      if (!Array.isArray(parsed)) return
      for (const item of parsed) {
        if (!item?.name || !item?.command) continue
        this.jobs.set(item.name, {
          name: item.name,
          command: item.command,
          cwd: item.cwd || this.workspaceDir,
          wanted: Boolean(item.wanted),
          restarts: Number(item.restarts) || 0,
          keepAwake: Boolean(item.keepAwake),
          state: item.wanted ? "pending" : "stopped",
        })
      }
    } catch {
      // ignore corrupted jobs file
    }
  }

  private async saveToDisk(): Promise<void> {
    await mkdir(this.jobsDir, { recursive: true })
    const serialized: StoredJob[] = [...this.jobs.values()].map(
      ({ name, command, cwd, wanted, restarts, keepAwake }) => ({
        name,
        command,
        cwd,
        wanted,
        restarts,
        keepAwake,
      }),
    )
    await writeFile(this.jobsFile, JSON.stringify(serialized, null, 2), "utf8")
  }

  private logPath(name: string): string {
    if (!NAME_RE.test(name)) throw new Error(`Invalid job name: ${name}`)
    const root = resolve(this.jobsDir)
    const full = resolve(root, `${name}.log`)
    if (!full.startsWith(root + sep)) throw new Error(`Invalid job log path: ${name}`)
    return full
  }

  private safeCwd(requested?: string): string {
    const root = realpathSync(resolve(this.workspaceDir))
    if (!requested || requested === "." || requested === root) return root
    const candidate = resolve(root, requested)
    if (!candidate.startsWith(root + sep)) return root
    try {
      const resolved = realpathSync(candidate)
      if (resolved !== root && !resolved.startsWith(root + sep)) return root
      return lstatSync(resolved).isDirectory() ? resolved : root
    } catch {
      return root
    }
  }

  private view(job: RuntimeJob): ManagedJob {
    return {
      name: job.name,
      command: job.command,
      cwd: job.cwd,
      state: job.state,
      ...(job.pid !== undefined ? { pid: job.pid } : {}),
      ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
      restarts: job.restarts,
      keepAwake: job.keepAwake,
      log: this.logPath(job.name),
    }
  }

  list(): ManagedJob[] {
    return [...this.jobs.values()].map((j) => this.view(j))
  }

  keepAwakeCount(): number {
    let count = 0
    for (const job of this.jobs.values()) {
      if (job.keepAwake && job.state === "running") count += 1
    }
    return count
  }

  private spawnJob(job: RuntimeJob, env: Record<string, string>): void {
    const logFile = this.logPath(job.name)
    const fd = openSync(logFile, "a")
    try {
      appendFileSync(logFile, `\n[moyai] ${new Date().toISOString()} starting: ${job.command}\n`)
    } catch {}
    const cwd = this.safeCwd(job.cwd)
    const child = spawn("bash", ["-lc", job.command], {
      cwd,
      env: {
        ...process.env,
        ...env,
        HOME: this.workspaceDir,
        MOYAI_SCOPE: `job:${job.name}`,
        FACTORY_SCOPE: `job:${job.name}`,
      },
      stdio: ["ignore", fd, fd],
      detached: true,
    })
    closeSync(fd)
    child.unref()
    job.pid = child.pid
    job.state = "running"
    job.exitCode = undefined
    job.wanted = true
    if (job.keepAwake && child.pid) {
      this.activity.trackBackgroundPid(child.pid)
    }
    child.on("exit", (code) => {
      if (child.pid) this.activity.untrackBackgroundPid(child.pid)
      if (job.pid !== child.pid) return
      job.pid = undefined
      job.exitCode = code ?? 1
      job.state = job.wanted ? "exited" : "stopped"
      try {
        appendFileSync(logFile, `\n[moyai] ${new Date().toISOString()} exited with code ${code}\n`)
      } catch {}
    })
  }

  async start(
    input: { name: string; command: string; cwd?: string; keepAwake?: boolean },
    env: Record<string, string>,
  ): Promise<{ job: ManagedJob; replaced: boolean }> {
    if (!NAME_RE.test(input.name)) {
      throw new Error("A job name must be lowercase letters, digits, - and _, at most 40 characters.")
    }
    if (!input.command.trim()) {
      throw new Error("A job needs a command.")
    }
    await mkdir(this.jobsDir, { recursive: true })
    const existing = this.jobs.get(input.name)
    if (existing) {
      await this.stop(existing.name)
    }
    const job: RuntimeJob = {
      name: input.name,
      command: input.command,
      cwd: input.cwd || this.workspaceDir,
      wanted: true,
      restarts: existing?.restarts ?? 0,
      keepAwake: Boolean(input.keepAwake),
      state: "pending",
    }
    this.jobs.set(job.name, job)
    this.spawnJob(job, env)
    await this.saveToDisk()
    return { job: this.view(job), replaced: Boolean(existing) }
  }

  async stop(name: string): Promise<ManagedJob> {
    const job = this.jobs.get(name)
    if (!job) throw new Error(`No job named ${name}.`)
    job.wanted = false
    const pid = job.pid
    if (pid) this.activity.untrackBackgroundPid(pid)
    await stopScopedProcesses(`job:${name}`, pid)
    job.state = "stopped"
    job.pid = undefined
    await this.saveToDisk()
    return this.view(job)
  }

  async restart(name: string, env: Record<string, string>): Promise<ManagedJob> {
    const job = this.jobs.get(name)
    if (!job) throw new Error(`No job named ${name}.`)
    await this.stop(name)
    job.restarts += 1
    this.spawnJob(job, env)
    await this.saveToDisk()
    return this.view(job)
  }

  async remove(name: string): Promise<void> {
    const job = this.jobs.get(name)
    if (!job) throw new Error(`No job named ${name}.`)
    await this.stop(name)
    this.jobs.delete(name)
    await this.saveToDisk()
  }

  logs(name: string, lines = 100): { job: ManagedJob; log: string } {
    const job = this.jobs.get(name)
    if (!job) throw new Error(`No job named ${name}.`)
    const file = this.logPath(name)
    const raw = existsSync(file) ? readFileSync(file, "utf8").slice(-400_000) : ""
    const bounded = Math.min(Math.max(1, lines), 5000)
    return {
      job: this.view(job),
      log: raw.split("\n").slice(-bounded).join("\n"),
    }
  }

  async resumeAfterRestore(env: Record<string, string>): Promise<string | null> {
    this.loadFromDisk()
    const wanted = [...this.jobs.values()].filter((j) => j.wanted)
    if (wanted.length === 0) return null
    await mkdir(this.jobsDir, { recursive: true })
    for (const job of wanted) {
      job.restarts += 1
      this.spawnJob(job, env)
    }
    await this.saveToDisk()
    const summary = wanted.map((j) => `${j.name} (pid ${j.pid ?? "?"})`).join(", ")
    return `[moyai] Workspace restored from checkpoint. Previous processes stopped; restarted managed jobs: ${summary}. Run \`moyai job list\` to check status.`
  }

  async stopAll(): Promise<void> {
    for (const job of [...this.jobs.values()]) {
      const pid = job.pid
      if (pid) this.activity.untrackBackgroundPid(pid)
      await stopScopedProcesses(`job:${job.name}`, pid)
    }
    this.jobs.clear()
  }
}

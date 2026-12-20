import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"

const MiB = 1024 * 1024
const thresholds = [0.75, 0.85, 0.92]

function byteCount(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return
  const count = Number(value)
  if (Number.isSafeInteger(count)) return count
}

export function readCgroupMemorySnapshot(cgroupDir = "/sys/fs/cgroup") {
  try {
    const max = byteCount(readFileSync(join(cgroupDir, "memory.max"), "utf8").trim())
    if (!max) return
    const current = byteCount(readFileSync(join(cgroupDir, "memory.current"), "utf8").trim())
    if (current === undefined) return
    const stat = readFileSync(join(cgroupDir, "memory.stat"), "utf8")
    const values = { anon: 0, file: 0, shmem: 0 }
    for (const [, key, value] of stat.matchAll(/^(anon|file|shmem)[ \t]+(\d+)[ \t]*$/gm)) {
      values[key as keyof typeof values] = byteCount(value) ?? 0
    }
    return { max, current, ...values }
  } catch {
    return undefined
  }
}

export function readTopProcessesByRss(procDir = "/proc", limit = 5) {
  const processes: Array<{ pid: number; comm: string; rssMiB: number }> = []
  if (limit <= 0) return processes
  let entries: string[]
  try {
    entries = readdirSync(procDir)
  } catch {
    return processes
  }
  const ranked: Array<{ pid: number; dir: string; rssMiB: number }> = []
  for (const entry of entries) {
    if (!/^[1-9]\d*$/.test(entry)) continue
    const dir = join(procDir, entry)
    try {
      const status = readFileSync(join(dir, "status"), "utf8")
      const rss = /^VmRSS:[ \t]+(\d+)[ \t]+kB[ \t]*$/m.exec(status)
      if (rss) {
        const rssKiB = byteCount(rss[1])
        if (rssKiB !== undefined) ranked.push({ pid: Number(entry), dir, rssMiB: rssKiB / 1024 })
      }
    } catch {
      // A process can exit during the snapshot.
    }
  }
  ranked.sort((a, b) => b.rssMiB - a.rssMiB || a.pid - b.pid)
  for (const { pid, dir, rssMiB } of ranked) {
    try {
      const comm = readFileSync(join(dir, "comm"), "utf8").trimEnd()
      if (comm) processes.push({ pid, comm, rssMiB })
      if (processes.length >= limit) break
    } catch {
      // Skip processes that exited before their name could be read.
    }
  }
  return processes
}

type MemoryMonitorOptions = {
  logger: { warn(fields: Record<string, unknown>, message: string): void }
  intervalMs?: number
  cooldownMs?: number
  cgroupDir?: string
  procDir?: string
}

export function startMemoryMonitor({ logger, intervalMs = 5_000, cooldownMs = 60_000, cgroupDir, procDir }: MemoryMonitorOptions) {
  const states = thresholds.map(threshold => ({ threshold, crossed: false, lastWarning: -Infinity }))
  const timer = setInterval(() => {
    const snapshot = readCgroupMemorySnapshot(cgroupDir)
    if (!snapshot) return
    const { current, max, anon, file, shmem } = snapshot
    const ratio = current / max
    const now = Date.now()
    let crossed: number | undefined
    for (const state of states) {
      if (ratio < state.threshold - 0.05) state.crossed = false
      if (ratio < state.threshold || state.crossed || now - state.lastWarning < cooldownMs) continue
      crossed = state.threshold
    }
    if (crossed === undefined) return
    for (const state of states) {
      if (state.threshold > crossed || state.crossed) continue
      state.crossed = true
      if (now - state.lastWarning >= cooldownMs) state.lastWarning = now
    }
    logger.warn({
      currentMiB: current / MiB, limitMiB: max / MiB, pct: ratio * 100, thresholdPct: crossed * 100,
      anonMiB: anon / MiB, fileMiB: file / MiB, shmemMiB: shmem / MiB,
      topProcesses: readTopProcessesByRss(procDir),
    }, "Sandbox memory crossed a pressure threshold")
  }, intervalMs)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}

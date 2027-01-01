import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"

// Kubernetes sets memory.oom.group=1 on cgroup v2, so a kernel OOM kills every
// process in the sandbox: the runner, the harness and the turn go with the one
// command that ran away. Kill that command's process group first so the agent
// sees a failed tool call and the sandbox survives.

const MiB = 1024 * 1024

function statValue(stat: string, key: string) {
  const match = new RegExp(`^${key}[ \\t]+(\\d+)[ \\t]*$`, "m").exec(stat)
  return match ? Number(match[1]) : undefined
}

/** Memory the kernel cannot reclaim without killing something: anon, shmem and unreclaimable kernel memory. */
export function readUnreclaimableMemory(cgroupDir = "/sys/fs/cgroup") {
  try {
    const maxText = readFileSync(join(cgroupDir, "memory.max"), "utf8").trim()
    if (!/^\d+$/.test(maxText)) return
    const max = Number(maxText)
    if (!Number.isSafeInteger(max) || max <= 0) return
    const stat = readFileSync(join(cgroupDir, "memory.stat"), "utf8")
    const anon = statValue(stat, "anon")
    if (anon === undefined) return
    const kernel = Math.max(0, (statValue(stat, "kernel") ?? 0) - (statValue(stat, "slab_reclaimable") ?? 0))
    return { max, unreclaimable: anon + (statValue(stat, "shmem") ?? 0) + kernel }
  } catch {
    return undefined
  }
}

export type ProcessInfo = { pid: number; ppid: number; pgid: number; uid: number; rssKiB: number; comm: string }

export function readProcesses(procDir = "/proc"): ProcessInfo[] {
  let entries: string[]
  try {
    entries = readdirSync(procDir)
  } catch {
    return []
  }
  const processes: ProcessInfo[] = []
  for (const entry of entries) {
    if (!/^[1-9]\d*$/.test(entry)) continue
    try {
      const stat = readFileSync(join(procDir, entry, "stat"), "utf8")
      const open = stat.indexOf("(")
      const close = stat.lastIndexOf(")")
      if (open < 0 || close < open) continue
      const [, ppid, pgid] = stat.slice(close + 2).split(" ")
      const status = readFileSync(join(procDir, entry, "status"), "utf8")
      const uid = /^Uid:[ \t]+(\d+)/m.exec(status)
      const rss = /^VmRSS:[ \t]+(\d+)[ \t]+kB/m.exec(status)
      if (!uid || !rss) continue
      processes.push({
        pid: Number(entry), ppid: Number(ppid), pgid: Number(pgid), uid: Number(uid[1]), rssKiB: Number(rss[1]),
        comm: stat.slice(open + 1, close),
      })
    } catch {
      // A process can exit during the scan.
    }
  }
  return processes
}

export type OomVictim = { pgid: number; uid: number; pid: number; comm: string; groupRssMiB: number }

export type VictimFilter = {
  /** Live harness adapters. They and their direct children (the agent CLI and its stdio servers) are kept. */
  harnessPids?: Iterable<number>
  /** Live runner services whose process groups must be kept. */
  protectedPids?: Iterable<number>
  /** Keep every process running as these UIDs. */
  protectUids?: readonly number[]
  /** Groups still cooling down after a failed signal. */
  skipGroups?: ReadonlySet<number>
}

/**
 * Pick the process group with the most resident memory that does not contain
 * init, the runner, its ancestors, a protected service, a harness adapter, or an
 * adapter's direct children. Other runner children, such as workspace preparation, stay eligible.
 */
export function chooseOomVictim(
  processes: ProcessInfo[], runnerPid: number, { harnessPids = [], protectedPids = [], protectUids = [], skipGroups }: VictimFilter = {},
): OomVictim | undefined {
  const byPid = new Map(processes.map(p => [p.pid, p]))
  const keepPids = new Set([1, runnerPid])
  for (let p = byPid.get(runnerPid); p && p.ppid > 0 && !keepPids.has(p.ppid); p = byPid.get(p.ppid)) keepPids.add(p.ppid)
  for (const pid of protectedPids) keepPids.add(pid)
  const adapters = new Set(harnessPids)
  for (const p of processes) if (adapters.has(p.pid) || adapters.has(p.ppid)) keepPids.add(p.pid)
  const protectedGroups = new Set<number>()
  for (const pid of keepPids) {
    const p = byPid.get(pid)
    if (p) protectedGroups.add(p.pgid)
  }
  const groups = new Map<number, { rssKiB: number; uids: Set<number>; top: ProcessInfo }>()
  for (const p of processes) {
    if (p.pgid <= 1 || protectedGroups.has(p.pgid) || skipGroups?.has(p.pgid)) continue
    const group = groups.get(p.pgid)
    if (!group) groups.set(p.pgid, { rssKiB: p.rssKiB, uids: new Set([p.uid]), top: p })
    else {
      group.rssKiB += p.rssKiB
      group.uids.add(p.uid)
      if (p.rssKiB > group.top.rssKiB) group.top = p
    }
  }
  let victim: { pgid: number; rssKiB: number; uids: Set<number>; top: ProcessInfo } | undefined
  for (const [pgid, group] of groups) {
    // One signal reaches the whole group only when every member shares a UID.
    if (group.uids.size !== 1 || protectUids.some(uid => group.uids.has(uid))) continue
    if (!victim || group.rssKiB > victim.rssKiB || (group.rssKiB === victim.rssKiB && pgid < victim.pgid)) {
      victim = { pgid, ...group }
    }
  }
  if (!victim) return
  return {
    pgid: victim.pgid, uid: victim.top.uid, pid: victim.top.pid, comm: victim.top.comm, groupRssMiB: victim.rssKiB / 1024,
  }
}

type OomGuardOptions = {
  logger: { warn(fields: Record<string, unknown>, message: string): void }
  /** Returns false (or throws) when the group could not be signalled. */
  kill(victim: OomVictim): boolean
  runnerPid?: number
  protectUids?: readonly number[]
  harnessPids?: () => Iterable<number>
  protectedPids?: () => Iterable<number>
  /** Fraction of memory.max that unreclaimable memory may reach before the guard acts. */
  ratio?: number
  intervalMs?: number
  /** Time for a killed group's memory to be released before the guard acts again. */
  settleMs?: number
  cgroupDir?: string
  procDir?: string
}

export function startOomGuard({
  logger, kill, runnerPid = process.pid, protectUids, harnessPids = () => [], protectedPids = () => [],
  ratio = 0.9, intervalMs = 1_000, settleMs = 3_000, cgroupDir, procDir,
}: OomGuardOptions) {
  const retryDelayMs = Math.max(3_000, 2 * intervalMs)
  let quietUntil = -Infinity
  const retryAfter = new Map<number, number>()
  const timer = setInterval(() => {
    const now = Date.now()
    if (now < quietUntil) return
    const memory = readUnreclaimableMemory(cgroupDir)
    if (!memory || memory.unreclaimable < memory.max * ratio) return
    const processes = readProcesses(procDir)
    const live = new Set(processes.map(p => p.pgid))
    for (const [pgid, deadline] of retryAfter) if (now >= deadline || !live.has(pgid)) retryAfter.delete(pgid)
    const skipGroups = new Set(retryAfter.keys())
    const victim = chooseOomVictim(processes, runnerPid, { harnessPids: harnessPids(), protectedPids: protectedPids(), protectUids, skipGroups })
    if (!victim) return
    const fields = { unreclaimableMiB: memory.unreclaimable / MiB, limitMiB: memory.max / MiB, ...victim }
    let killed = false
    try {
      killed = kill(victim)
    } catch {}
    if (!killed) {
      retryAfter.set(victim.pgid, Date.now() + retryDelayMs)
      logger.warn(fields, "Could not kill the largest process group under memory pressure")
      return
    }
    quietUntil = Date.now() + settleMs
    logger.warn(fields, "Killed the largest process group to keep the sandbox under its memory limit")
  }, intervalMs)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}

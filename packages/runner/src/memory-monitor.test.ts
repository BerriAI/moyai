import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { readCgroupMemorySnapshot, readTopProcessesByRss, startMemoryMonitor } from "./memory-monitor.js"

const MiB = 1024 * 1024

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "moyai-memory-monitor-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeCgroup(dir: string, current: number, max = String(100 * MiB)) {
  writeFileSync(join(dir, "memory.max"), max)
  writeFileSync(join(dir, "memory.current"), String(current * MiB))
  writeFileSync(join(dir, "memory.stat"), `anon ${42 * MiB}\nfile ${26 * MiB}\nshmem ${3 * MiB}\ninactive_file 16384\n`)
}

function writeProcess(dir: string, pid: number, rssKiB: number, comm?: string) {
  const process = join(dir, String(pid))
  mkdirSync(process)
  writeFileSync(join(process, "status"), `Name:\tignored\nVmRSS:\t${rssKiB} kB\n`)
  if (comm) writeFileSync(join(process, "comm"), `${comm}\n`)
}

test("readCgroupMemorySnapshot reads byte counts for a limited cgroup", t => {
  const dir = fixture(t)
  writeCgroup(dir, 75)
  assert.deepEqual(readCgroupMemorySnapshot(dir), {
    max: 100 * MiB, current: 75 * MiB, anon: 42 * MiB, file: 26 * MiB, shmem: 3 * MiB,
  })
})

test("readCgroupMemorySnapshot skips unlimited, invalid and unreadable snapshots", t => {
  const dir = fixture(t)
  assert.equal(readCgroupMemorySnapshot(dir), undefined)
  for (const max of ["max\n", "", "0", "-1", "100 invalid"]) {
    writeCgroup(dir, 75, max)
    assert.equal(readCgroupMemorySnapshot(dir), undefined)
  }
  writeCgroup(dir, 75)
  rmSync(join(dir, "memory.stat"))
  assert.equal(readCgroupMemorySnapshot(dir), undefined)
})

test("readTopProcessesByRss ranks processes, reads comm only for names, and skips missing entries", t => {
  const dir = fixture(t)
  writeProcess(dir, 34, 3072, "practice worker")
  writeProcess(dir, 7, 1536, "runner")
  writeProcess(dir, 42, 4096, "node")
  writeProcess(dir, 5, 8192)
  mkdirSync(join(dir, "9"))
  mkdirSync(join(dir, "self"))
  for (const file of ["cmdline", "environ"]) writeFileSync(join(dir, "42", file), "not part of the process summary")
  assert.deepEqual(readTopProcessesByRss(dir, 2), [
    { pid: 42, comm: "node", rssMiB: 4 },
    { pid: 34, comm: "practice worker", rssMiB: 3 },
  ])
  assert.equal(readTopProcessesByRss(dir).length, 3)
  assert.deepEqual(readTopProcessesByRss(dir, 0), [])
  assert.deepEqual(readTopProcessesByRss(join(dir, "missing")), [])
})

test("startMemoryMonitor warns on upward crossings, with hysteresis, cooldown and cleanup", t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] })
  const dir = fixture(t)
  const proc = fixture(t)
  writeProcess(proc, 10, 4096, "node")
  const warnings: Record<string, unknown>[] = []
  const monitor = startMemoryMonitor({
    cgroupDir: dir, procDir: proc, intervalMs: 100, cooldownMs: 1000,
    logger: { warn: fields => warnings.push(fields) },
  })
  t.after(monitor.stop)
  function sample(current: number) {
    writeCgroup(dir, current)
    t.mock.timers.tick(100)
  }
  t.mock.timers.tick(100)
  sample(74)
  assert.equal(warnings.length, 0)
  sample(75)
  assert.deepEqual(warnings[0], {
    currentMiB: 75, limitMiB: 100, pct: 75, thresholdPct: 75,
    anonMiB: 42, fileMiB: 26, shmemMiB: 3, topProcesses: [{ pid: 10, comm: "node", rssMiB: 4 }],
  })
  sample(85)
  sample(92)
  sample(95)
  sample(72)
  sample(92)
  assert.deepEqual(warnings.map(w => w.thresholdPct), [75, 85, 92])
  sample(72)
  t.mock.timers.tick(1000)
  sample(72)
  sample(75)
  assert.equal(warnings.length, 3)
  sample(69)
  sample(75)
  assert.deepEqual(warnings.map(w => w.thresholdPct), [75, 85, 92, 75])
  monitor.stop()
  sample(95)
  assert.equal(warnings.length, 4)
})

test("startMemoryMonitor reports a sustained re-crossing once cooldown expires", t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] })
  const dir = fixture(t)
  const warnings: unknown[] = []
  writeCgroup(dir, 75)
  const monitor = startMemoryMonitor({
    cgroupDir: dir, procDir: dir, intervalMs: 100, cooldownMs: 500,
    logger: { warn: fields => warnings.push(fields.thresholdPct) },
  })
  t.after(monitor.stop)
  t.mock.timers.tick(100)
  writeCgroup(dir, 69)
  t.mock.timers.tick(100)
  writeCgroup(dir, 75)
  t.mock.timers.tick(300)
  assert.deepEqual(warnings, [75])
  t.mock.timers.tick(100)
  assert.deepEqual(warnings, [75, 75])
  t.mock.timers.tick(500)
  assert.deepEqual(warnings, [75, 75])
})

test("startMemoryMonitor emits one warning for a jump above multiple thresholds", t => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const dir = fixture(t)
  writeCgroup(dir, 95)
  const warnings: unknown[] = []
  const monitor = startMemoryMonitor({
    cgroupDir: dir, procDir: dir, logger: { warn: fields => warnings.push(fields.thresholdPct) },
  })
  t.after(monitor.stop)
  t.mock.timers.tick(4999)
  assert.deepEqual(warnings, [])
  t.mock.timers.tick(1)
  assert.deepEqual(warnings, [92])
})

test("startMemoryMonitor does not emit a deferred lower warning after a higher warning", t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] })
  const dir = fixture(t)
  const warnings: unknown[] = []
  writeCgroup(dir, 75)
  const monitor = startMemoryMonitor({
    cgroupDir: dir, procDir: dir, intervalMs: 100, cooldownMs: 500,
    logger: { warn: fields => warnings.push(fields.thresholdPct) },
  })
  t.after(monitor.stop)
  t.mock.timers.tick(100)
  writeCgroup(dir, 69)
  t.mock.timers.tick(100)
  writeCgroup(dir, 85)
  t.mock.timers.tick(100)
  assert.deepEqual(warnings, [75, 85])
  t.mock.timers.tick(500)
  assert.deepEqual(warnings, [75, 85])
})

test("startMemoryMonitor coalesces without extending an active lower cooldown", t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] })
  const dir = fixture(t)
  const warnings: unknown[] = []
  writeCgroup(dir, 75)
  const monitor = startMemoryMonitor({
    cgroupDir: dir, procDir: dir, intervalMs: 100, cooldownMs: 500,
    logger: { warn: fields => warnings.push(fields.thresholdPct) },
  })
  t.after(monitor.stop)
  t.mock.timers.tick(100)
  writeCgroup(dir, 69)
  t.mock.timers.tick(100)
  writeCgroup(dir, 85)
  t.mock.timers.tick(100)
  writeCgroup(dir, 69)
  t.mock.timers.tick(100)
  writeCgroup(dir, 75)
  t.mock.timers.tick(100)
  assert.deepEqual(warnings, [75, 85])
  t.mock.timers.tick(100)
  assert.deepEqual(warnings, [75, 85, 75])
})

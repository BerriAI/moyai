import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { chooseOomVictim, readProcesses, readUnreclaimableMemory, startOomGuard, type OomVictim, type ProcessInfo } from "./oom-guard.js"

const MiB = 1024 * 1024

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "moyai-oom-guard-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeCgroup(dir: string, { max = String(100 * MiB), anon = 0, shmem = 0, kernel = 0, slabReclaimable = 0 } = {}) {
  writeFileSync(join(dir, "memory.max"), `${max}\n`)
  writeFileSync(join(dir, "memory.stat"), [
    `anon ${anon * MiB}`, `file ${50 * MiB}`, `kernel ${kernel * MiB}`, `shmem ${shmem * MiB}`, `slab_reclaimable ${slabReclaimable * MiB}`,
  ].join("\n") + "\n")
}

function writeProcess(dir: string, p: ProcessInfo) {
  const path = join(dir, String(p.pid))
  mkdirSync(path)
  writeFileSync(join(path, "stat"), `${p.pid} (${p.comm}) S ${p.ppid} ${p.pgid} ${p.pgid} 0 -1 4194560 0 0`)
  writeFileSync(join(path, "status"), `Name:\t${p.comm}\nUid:\t${p.uid}\t${p.uid}\t${p.uid}\t${p.uid}\nVmRSS:\t${p.rssKiB} kB\n`)
}

const kiB = (mib: number) => mib * 1024
const harness = { harnessPids: [43] }
// The layout of a live sandbox: execd -> runner -> claude-code-acp -> claude -> bash (own group) -> tool.
const sandbox: ProcessInfo[] = [
  { pid: 1, ppid: 0, pgid: 1, uid: 1000, rssKiB: kiB(25), comm: "execd" },
  { pid: 30, ppid: 1, pgid: 30, uid: 1000, rssKiB: kiB(200), comm: "node" },
  { pid: 43, ppid: 30, pgid: 43, uid: 1001, rssKiB: kiB(110), comm: "node" },
  { pid: 182, ppid: 43, pgid: 43, uid: 1001, rssKiB: kiB(400), comm: "claude" },
  { pid: 190, ppid: 182, pgid: 43, uid: 1001, rssKiB: kiB(900), comm: "mcp-server" },
  { pid: 800, ppid: 182, pgid: 800, uid: 1001, rssKiB: kiB(3), comm: "bash" },
  { pid: 801, ppid: 800, pgid: 800, uid: 1001, rssKiB: kiB(60), comm: "npm run typeche" },
  { pid: 802, ppid: 801, pgid: 800, uid: 1001, rssKiB: kiB(1900), comm: "node" },
  { pid: 900, ppid: 182, pgid: 900, uid: 1001, rssKiB: kiB(3), comm: "bash" },
  { pid: 901, ppid: 900, pgid: 900, uid: 1001, rssKiB: kiB(1200), comm: "esbuild" },
]

test("readUnreclaimableMemory counts anon, shmem and unreclaimable kernel memory", t => {
  const dir = fixture(t)
  writeCgroup(dir, { anon: 60, shmem: 5, kernel: 20, slabReclaimable: 8 })
  assert.deepEqual(readUnreclaimableMemory(dir), { max: 100 * MiB, unreclaimable: 77 * MiB })
})

test("readUnreclaimableMemory is disabled without a numeric memory limit", t => {
  const dir = fixture(t)
  assert.equal(readUnreclaimableMemory(dir), undefined)
  for (const max of ["max", "", "0"]) {
    writeCgroup(dir, { max, anon: 60 })
    assert.equal(readUnreclaimableMemory(dir), undefined)
  }
})

test("readProcesses parses stat and status, including names with spaces and parentheses", t => {
  const dir = fixture(t)
  writeProcess(dir, { pid: 7, ppid: 3, pgid: 7, uid: 1001, rssKiB: 2048, comm: "npm (run) x" })
  mkdirSync(join(dir, "8"))
  mkdirSync(join(dir, "self"))
  assert.deepEqual(readProcesses(dir), [{ pid: 7, ppid: 3, pgid: 7, uid: 1001, rssKiB: 2048, comm: "npm (run) x" }])
})

test("chooseOomVictim picks the largest tool process group and never the runner or harness", () => {
  assert.deepEqual(chooseOomVictim(sandbox, 30, harness), { pgid: 800, uid: 1001, pid: 802, comm: "node", groupRssMiB: 1963 })
  // The harness group (adapter, agent CLI and its stdio servers) stays even when it is the largest.
  const harnessHeavy = sandbox.map(p => p.pid === 190 ? { ...p, rssKiB: kiB(5000) } : p)
  assert.equal(chooseOomVictim(harnessHeavy, 30, harness)?.pgid, 800)
  // Nothing outside the protected groups means nothing to kill.
  assert.equal(chooseOomVictim(sandbox.filter(p => p.pid < 800), 30, harness), undefined)
})

test("chooseOomVictim protects adapter children that lead their own group and the runner and browser UIDs under isolation", () => {
  // A harness whose adapter runs tool shells directly: the shell's group is protected, so the guard stands down.
  const direct = sandbox.map(p => p.pid === 800 ? { ...p, ppid: 43 } : p)
  assert.equal(chooseOomVictim(direct, 30, harness)?.pgid, 900)
  const runnerHelper: ProcessInfo = { pid: 950, ppid: 30, pgid: 950, uid: 1000, rssKiB: kiB(5000), comm: "chromium" }
  const helperChild: ProcessInfo = { pid: 951, ppid: 1, pgid: 951, uid: 1003, rssKiB: kiB(5000), comm: "chromium" }
  assert.equal(chooseOomVictim([...sandbox, runnerHelper, helperChild], 30, { ...harness, protectUids: [1000, 1003] })?.pgid, 800)
  assert.equal(chooseOomVictim([...sandbox, runnerHelper, helperChild], 30, harness)?.pgid, 950)
})

test("chooseOomVictim skips groups that mix UIDs", () => {
  const mixed = sandbox.map(p => p.pid === 801 ? { ...p, uid: 1000 } : p)
  assert.equal(chooseOomVictim(mixed, 30, harness)?.pgid, 900)
})

test("startOomGuard kills the victim only above the ratio and waits for memory to settle", async t => {
  const cgroup = fixture(t)
  const proc = fixture(t)
  for (const p of sandbox) writeProcess(proc, p)
  writeCgroup(cgroup, { anon: 85 })
  const killed: OomVictim[] = []
  const warnings: Array<Record<string, unknown>> = []
  const guard = startOomGuard({
    runnerPid: 30, harnessPids: () => [43], cgroupDir: cgroup, procDir: proc, intervalMs: 5, settleMs: 60_000,
    kill: victim => { killed.push(victim); return true },
    logger: { warn: fields => { warnings.push(fields) } },
  })
  t.after(() => guard.stop())
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(killed.length, 0)
  writeCgroup(cgroup, { anon: 95 })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(killed.length, 1)
  assert.equal(killed[0].pgid, 800)
  assert.equal(warnings[0].unreclaimableMiB, 95)
  assert.equal(warnings[0].limitMiB, 100)
})

test("chooseOomVictim keeps non-harness runner children, such as workspace preparation, eligible", () => {
  const preparation: ProcessInfo[] = [
    { pid: 700, ppid: 30, pgid: 700, uid: 1000, rssKiB: kiB(3), comm: "sh" },
    { pid: 701, ppid: 700, pgid: 700, uid: 1000, rssKiB: kiB(2500), comm: "npm ci" },
  ]
  assert.equal(chooseOomVictim([...sandbox, ...preparation], 30, harness)?.pgid, 700)
})

test("startOomGuard protects live desktop process groups without protecting workspace children", t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] })
  const cgroup = fixture(t)
  const proc = fixture(t)
  for (const p of sandbox) writeProcess(proc, p)
  writeProcess(proc, { pid: 710, ppid: 30, pgid: 710, uid: 1000, rssKiB: kiB(3000), comm: "Xvfb" })
  writeProcess(proc, { pid: 711, ppid: 710, pgid: 710, uid: 1000, rssKiB: kiB(4000), comm: "desktop child" })
  writeProcess(proc, { pid: 720, ppid: 30, pgid: 720, uid: 1000, rssKiB: kiB(2500), comm: "tar" })
  writeCgroup(cgroup, { anon: 95 })
  let helpers: number[] = []
  const attempts: number[] = []
  const guard = startOomGuard({
    runnerPid: 30, harnessPids: () => [43], protectedPids: () => helpers,
    cgroupDir: cgroup, procDir: proc, intervalMs: 100, settleMs: 0,
    kill: victim => { attempts.push(victim.pgid); return true },
    logger: { warn: () => {} },
  })
  t.after(guard.stop)
  helpers = [710]
  t.mock.timers.tick(100)
  assert.deepEqual(attempts, [720])
  helpers = []
  t.mock.timers.tick(100)
  assert.deepEqual(attempts, [720, 710])
})

test("startOomGuard reports a failed kill and moves on to the next group", t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] })
  const cgroup = fixture(t)
  const proc = fixture(t)
  for (const p of sandbox) writeProcess(proc, p)
  writeCgroup(cgroup, { anon: 95 })
  const attempts: number[] = []
  const messages: string[] = []
  const guard = startOomGuard({
    runnerPid: 30, harnessPids: () => [43], cgroupDir: cgroup, procDir: proc, intervalMs: 1_000, settleMs: 60_000,
    kill: victim => {
      attempts.push(victim.pgid)
      if (victim.pgid === 800) {
        if (attempts.length === 1) throw new Error("EPERM")
        return true
      }
      return false
    },
    logger: { warn: (_fields, message) => { messages.push(message) } },
  })
  t.after(() => guard.stop())
  t.mock.timers.tick(1_000)
  t.mock.timers.tick(1_000)
  t.mock.timers.tick(1_000)
  assert.deepEqual(attempts, [800, 900])
  assert.deepEqual(messages, [
    "Could not kill the largest process group under memory pressure",
    "Could not kill the largest process group under memory pressure",
  ])
  t.mock.timers.tick(1_000)
  assert.deepEqual(attempts, [800, 900, 800])
  assert.equal(messages[2], "Killed the largest process group to keep the sandbox under its memory limit")
})

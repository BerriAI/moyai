import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { cgroupConcurrencyEnv, readCgroupCpuQuota } from "./cgroup-limits.js"

test("readCgroupCpuQuota floors a quota and returns at least one worker", t => {
  const dir = mkdtempSync(join(tmpdir(), "moyai-cgroup-cpu-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [raw, expected] of [["100000 100000\n", 1], ["50000 100000", 1], ["250000 100000", 2]] as const) {
    writeFileSync(join(dir, "cpu.max"), raw)
    assert.equal(readCgroupCpuQuota(dir), expected)
  }
})

test("readCgroupCpuQuota falls back for missing, unlimited, and invalid quotas", t => {
  const dir = mkdtempSync(join(tmpdir(), "moyai-cgroup-cpu-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.equal(readCgroupCpuQuota(dir), availableParallelism())
  for (const raw of ["", "max 100000", "-1 100000", "0 100000", "100000 0", "1e5 100000", "100000 100000 extra"]) {
    writeFileSync(join(dir, "cpu.max"), raw)
    assert.equal(readCgroupCpuQuota(dir), availableParallelism(), raw)
  }
})

test("cgroupConcurrencyEnv provides defaults without overriding nonempty settings", () => {
  const defaults = {
    GOMAXPROCS: "2", CARGO_BUILD_JOBS: "2", RAYON_NUM_THREADS: "2", CMAKE_BUILD_PARALLEL_LEVEL: "2",
    PYTEST_XDIST_AUTO_NUM_WORKERS: "2", OMP_NUM_THREADS: "2", OPENBLAS_NUM_THREADS: "2", MKL_NUM_THREADS: "2",
  }
  assert.deepEqual(cgroupConcurrencyEnv(2, {}), defaults)
  const { GOMAXPROCS, OMP_NUM_THREADS, ...remaining } = defaults
  const env = { GOMAXPROCS: "6", OMP_NUM_THREADS: "0", MKL_NUM_THREADS: "", CARGO_BUILD_JOBS: undefined, OTHER: "kept" }
  assert.deepEqual(cgroupConcurrencyEnv(2, env), remaining)
  assert.deepEqual(cgroupConcurrencyEnv(2, defaults), {})
  assert.equal(env.MKL_NUM_THREADS, "")
})

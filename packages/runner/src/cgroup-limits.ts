import { readFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import { join } from "node:path"

const concurrencyKeys = [
  "GOMAXPROCS",
  "CARGO_BUILD_JOBS",
  "RAYON_NUM_THREADS",
  "CMAKE_BUILD_PARALLEL_LEVEL",
  "PYTEST_XDIST_AUTO_NUM_WORKERS",
  "OMP_NUM_THREADS",
  "OPENBLAS_NUM_THREADS",
  "MKL_NUM_THREADS",
]

export function readCgroupCpuQuota(cgroupDir = "/sys/fs/cgroup"): number {
  try {
    const raw = readFileSync(join(cgroupDir, "cpu.max"), "utf8").trim()
    const match = /^(\d+)\s+(\d+)$/.exec(raw)
    if (match) {
      const quota = Number(match[1])
      const period = Number(match[2])
      if (Number.isSafeInteger(quota) && Number.isSafeInteger(period) && quota > 0 && period > 0) {
        return Math.max(1, Math.floor(quota / period))
      }
    }
  } catch {
    // The cgroup v2 controller is not available on every runner.
  }
  return availableParallelism()
}

export function cgroupConcurrencyEnv(cpus: number, baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(concurrencyKeys.filter(key => !baseEnv[key]).map(key => [key, String(cpus)]))
}

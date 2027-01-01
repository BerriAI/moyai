export const DEFAULT_SANDBOX_IDLE_TIMEOUT_SECONDS = 900
export const DEFAULT_SANDBOX_READY_TIMEOUT_SECONDS = 180
export const DEFAULT_WARM_POOL_MIN = 2
export const DEFAULT_WARM_POOL_MAX = 10
export const DEFAULT_WARM_POOL_MAX_CONCURRENT_CREATES = 3
export const DEFAULT_WARM_POOL_OVERFLOW = "queue" as const
export const DEFAULT_CHECKPOINT_MAX_BYTES = 1024 ** 3
export const MAX_CHECKPOINT_MAX_BYTES = 1024 ** 3

export type WarmPoolOverflow = "queue" | "create"

export const memoryQuantityPattern = /^(\d+)(?:\.(\d+))?([KMGTPE]i|[kMGTPE])$/

export function memoryBytes(quantity: string): bigint | undefined {
  const match = memoryQuantityPattern.exec(quantity)
  if (!match) return undefined
  const [, whole, fraction = "", unit] = match
  const binary = unit.endsWith("i")
  const exponent = BigInt("KMGTPE".indexOf(unit[0].toUpperCase()) + 1)
  const denominator = 10n ** BigInt(fraction.length)
  // Compare at Kubernetes quantity precision, without dropping fractional bytes.
  const numerator = BigInt(whole + fraction) * (binary ? 1024n : 1000n) ** exponent * 1_000_000_000n
  return (numerator + denominator - 1n) / denominator
}

export function memoryRequestExceedsLimit(request: string, limit: string): boolean {
  const requestBytes = memoryBytes(request)
  const limitBytes = memoryBytes(limit)
  return requestBytes !== undefined && limitBytes !== undefined && requestBytes > limitBytes
}

// Ephemeral storage uses the same Kubernetes quantity syntax as memory.
export function ephemeralStorageRequestExceedsLimit(request: string, limit: string): boolean {
  return memoryRequestExceedsLimit(request, limit)
}

export interface BlueprintOverrideInput {
  cpu?: string | null
  cpuRequest?: string | null
  memory?: string | null
  memoryRequest?: string | null
  ephemeralStorageRequest?: string | null
  ephemeralStorageLimit?: string | null
  idleTimeoutSeconds?: number | null
  prepareCommands?: string[] | null
}

export interface RuntimeSettingsInput {
  sandboxIdleTimeoutSeconds?: number | null
  releaseTaskSandboxesAfterTurn?: boolean | null
  openSandboxWarmPoolMin?: number | null
  openSandboxWarmPoolMax?: number | null
  openSandboxWarmPoolMaxConcurrentCreates?: number | null
  openSandboxWarmPoolOverflow?: WarmPoolOverflow | null
  openSandboxReadyTimeoutSeconds?: number | null
  checkpointMaxBytes?: number | null
  blueprints?: Record<string, BlueprintOverrideInput | null>
}

export interface BlueprintSettingsSnapshot {
  cpu: string
  cpuRequest: string | null
  memory: string
  memoryRequest: string | null
  ephemeralStorageRequest: string | null
  ephemeralStorageLimit: string | null
  idleTimeoutSeconds: number
  prepareCommands: string[]
}

export interface BlueprintSettingsOverrides {
  cpu: string | null
  cpuRequest: string | null
  memory: string | null
  memoryRequest: string | null
  ephemeralStorageRequest: string | null
  ephemeralStorageLimit: string | null
  idleTimeoutSeconds: number | null
  prepareCommands: string[] | null
}

export interface BlueprintSettingsView {
  id: string
  name: string
  description: string
  defaults: BlueprintSettingsSnapshot
  overrides: BlueprintSettingsOverrides
  effective: BlueprintSettingsSnapshot
}

export interface RuntimeGlobalSettingsSnapshot {
  sandboxIdleTimeoutSeconds: number
  releaseTaskSandboxesAfterTurn: boolean
  openSandboxWarmPoolMin: number
  openSandboxWarmPoolMax: number
  openSandboxWarmPoolMaxConcurrentCreates: number
  openSandboxWarmPoolOverflow: WarmPoolOverflow
  openSandboxReadyTimeoutSeconds: number
  checkpointMaxBytes: number
}

export interface RuntimeGlobalSettingsOverrides {
  sandboxIdleTimeoutSeconds: number | null
  releaseTaskSandboxesAfterTurn: boolean | null
  openSandboxWarmPoolMin: number | null
  openSandboxWarmPoolMax: number | null
  openSandboxWarmPoolMaxConcurrentCreates: number | null
  openSandboxWarmPoolOverflow: WarmPoolOverflow | null
  openSandboxReadyTimeoutSeconds: number | null
  checkpointMaxBytes: number | null
}

export interface RuntimeSettingsView extends RuntimeGlobalSettingsSnapshot {
  defaults?: RuntimeGlobalSettingsSnapshot
  overrides?: RuntimeGlobalSettingsOverrides
  blueprints: BlueprintSettingsView[]
  updatedAt: string | null
}

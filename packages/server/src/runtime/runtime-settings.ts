import { z } from "zod"
import {
  DEFAULT_BLUEPRINTS,
  DEFAULT_CHECKPOINT_MAX_BYTES,
  DEFAULT_SANDBOX_IDLE_TIMEOUT_SECONDS,
  DEFAULT_SANDBOX_READY_TIMEOUT_SECONDS,
  DEFAULT_WARM_POOL_MAX,
  DEFAULT_WARM_POOL_MAX_CONCURRENT_CREATES,
  DEFAULT_WARM_POOL_MIN,
  DEFAULT_WARM_POOL_OVERFLOW,
  MAX_CHECKPOINT_MAX_BYTES,
  PrepareCommands,
  type Blueprint,
  type BlueprintSettingsView,
  type RuntimeSettingsView,
  type WarmPoolOverflow,
} from "@moyai/shared"
import { EphemeralStorageQuantity, MemoryLimit, ephemeralStorageRequestExceedsLimit, memoryRequestExceedsLimit, type AppConfig } from "../config.js"
import type { Store } from "../db/store.js"

export const RUNTIME_SETTINGS_KEY = "runtime_settings"
const CACHE_MS = 10_000

const cpuQuantityPattern = /^(\d+)(?:\.(\d{1,3})|(m))?$/
const CpuQuantity = z.union([z.number(), z.string()])
  .transform(value => String(value).trim())
  .pipe(z.string().regex(cpuQuantityPattern, "Use CPU cores or millicores, e.g. 4 or 500m"))
  .refine(value => parseFloat(value) > 0, "CPU must be positive")

function cpuMillicores(quantity: string): bigint | undefined {
  const match = cpuQuantityPattern.exec(quantity)
  if (!match) return undefined
  const [, whole, fraction = "", millicores] = match
  return millicores ? BigInt(whole) : BigInt(whole) * 1000n + BigInt(fraction.padEnd(3, "0"))
}

const MemoryQuantity = z.string().trim().pipe(MemoryLimit)
const StorageQuantity = z.string().trim().pipe(EphemeralStorageQuantity)

const BlueprintId = z.string().refine(
  id => DEFAULT_BLUEPRINTS.some(blueprint => blueprint.id === id),
  "Unknown blueprint ID",
)

const StoredBlueprintOverrideSchema = z.object({
  cpu: CpuQuantity.optional(),
  cpuRequest: CpuQuantity.optional(),
  memory: MemoryQuantity.optional(),
  memoryRequest: MemoryQuantity.optional(),
  ephemeralStorageRequest: StorageQuantity.optional(),
  ephemeralStorageLimit: StorageQuantity.optional(),
  idleTimeoutSeconds: z.number().int().min(0).optional(),
  prepareCommands: PrepareCommands.optional(),
}).strict()

const BlueprintOverrideInputSchema = z.object({
  cpu: CpuQuantity.nullable().optional(),
  cpuRequest: CpuQuantity.nullable().optional(),
  memory: MemoryQuantity.nullable().optional(),
  memoryRequest: MemoryQuantity.nullable().optional(),
  ephemeralStorageRequest: StorageQuantity.nullable().optional(),
  ephemeralStorageLimit: StorageQuantity.nullable().optional(),
  idleTimeoutSeconds: z.number().int().min(0).nullable().optional(),
  prepareCommands: PrepareCommands.nullable().optional(),
}).strict()

const StoredRuntimeSettingsSchema = z.object({
  sandboxIdleTimeoutSeconds: z.number().int().min(0).optional(),
  releaseTaskSandboxesAfterTurn: z.boolean().optional(),
  openSandboxWarmPoolMin: z.number().int().min(0).optional(),
  openSandboxWarmPoolMax: z.number().int().min(0).optional(),
  openSandboxWarmPoolMaxConcurrentCreates: z.number().int().min(1).optional(),
  openSandboxWarmPoolOverflow: z.enum(["queue", "create"]).optional(),
  openSandboxReadyTimeoutSeconds: z.number().int().positive().optional(),
  checkpointMaxBytes: z.number().int().positive().max(MAX_CHECKPOINT_MAX_BYTES).optional(),
  blueprints: z.record(BlueprintId, StoredBlueprintOverrideSchema).optional(),
}).strict()

export const RuntimeSettingsInputSchema = z.object({
  sandboxIdleTimeoutSeconds: z.number().int().min(0).nullable().optional(),
  releaseTaskSandboxesAfterTurn: z.boolean().nullable().optional(),
  openSandboxWarmPoolMin: z.number().int().min(0).nullable().optional(),
  openSandboxWarmPoolMax: z.number().int().min(0).nullable().optional(),
  openSandboxWarmPoolMaxConcurrentCreates: z.number().int().min(1).nullable().optional(),
  openSandboxWarmPoolOverflow: z.enum(["queue", "create"]).nullable().optional(),
  openSandboxReadyTimeoutSeconds: z.number().int().positive().nullable().optional(),
  checkpointMaxBytes: z.number().int().positive().max(MAX_CHECKPOINT_MAX_BYTES).nullable().optional(),
  blueprints: z.record(BlueprintId, BlueprintOverrideInputSchema.nullable()).optional(),
}).strict()

export type RuntimeSettingsInput = z.infer<typeof RuntimeSettingsInputSchema>
type StoredBlueprintOverride = z.infer<typeof StoredBlueprintOverrideSchema>
type StoredRuntimeSettings = z.infer<typeof StoredRuntimeSettingsSchema>

export class RuntimeSettingsError extends Error {
  readonly statusCode = 400
}

export interface EffectiveRuntimeSettings {
  sandboxIdleTimeoutSeconds: number
  releaseTaskSandboxesAfterTurn: boolean
  openSandboxWarmPoolMin: number
  openSandboxWarmPoolMax: number
  openSandboxWarmPoolMaxConcurrentCreates: number
  openSandboxWarmPoolOverflow: WarmPoolOverflow
  openSandboxReadyTimeoutSeconds: number
  checkpointMaxBytes: number
  blueprintIdleTimeouts: Record<string, number>
  blueprintPrepareCommands: Record<string, string[]>
  blueprints: Map<string, Blueprint>
}

function cleanBlueprintOverride(override: StoredBlueprintOverride): StoredBlueprintOverride | undefined {
  const cleaned: StoredBlueprintOverride = {}
  if (override.cpu !== undefined) cleaned.cpu = override.cpu
  if (override.cpuRequest !== undefined) cleaned.cpuRequest = override.cpuRequest
  if (override.memory !== undefined) cleaned.memory = override.memory
  if (override.memoryRequest !== undefined) cleaned.memoryRequest = override.memoryRequest
  if (override.ephemeralStorageRequest !== undefined) cleaned.ephemeralStorageRequest = override.ephemeralStorageRequest
  if (override.ephemeralStorageLimit !== undefined) cleaned.ephemeralStorageLimit = override.ephemeralStorageLimit
  if (override.idleTimeoutSeconds !== undefined) cleaned.idleTimeoutSeconds = override.idleTimeoutSeconds
  if (override.prepareCommands !== undefined) cleaned.prepareCommands = override.prepareCommands
  return Object.keys(cleaned).length ? cleaned : undefined
}

function cleanStored(stored: StoredRuntimeSettings): StoredRuntimeSettings | null {
  const out: StoredRuntimeSettings = {}
  if (stored.sandboxIdleTimeoutSeconds !== undefined) out.sandboxIdleTimeoutSeconds = stored.sandboxIdleTimeoutSeconds
  if (stored.releaseTaskSandboxesAfterTurn !== undefined) out.releaseTaskSandboxesAfterTurn = stored.releaseTaskSandboxesAfterTurn
  if (stored.openSandboxWarmPoolMin !== undefined) out.openSandboxWarmPoolMin = stored.openSandboxWarmPoolMin
  if (stored.openSandboxWarmPoolMax !== undefined) out.openSandboxWarmPoolMax = stored.openSandboxWarmPoolMax
  if (stored.openSandboxWarmPoolMaxConcurrentCreates !== undefined) {
    out.openSandboxWarmPoolMaxConcurrentCreates = stored.openSandboxWarmPoolMaxConcurrentCreates
  }
  if (stored.openSandboxWarmPoolOverflow !== undefined) out.openSandboxWarmPoolOverflow = stored.openSandboxWarmPoolOverflow
  if (stored.openSandboxReadyTimeoutSeconds !== undefined) out.openSandboxReadyTimeoutSeconds = stored.openSandboxReadyTimeoutSeconds
  if (stored.checkpointMaxBytes !== undefined) out.checkpointMaxBytes = stored.checkpointMaxBytes
  if (stored.blueprints) {
    const blueprints: Record<string, StoredBlueprintOverride> = {}
    for (const [id, override] of Object.entries(stored.blueprints)) {
      const cleaned = cleanBlueprintOverride(override)
      if (cleaned) blueprints[id] = cleaned
    }
    if (Object.keys(blueprints).length) out.blueprints = blueprints
  }
  return Object.keys(out).length ? out : null
}

function resolveBlueprint(
  base: Blueprint,
  config: AppConfig,
  override?: StoredBlueprintOverride,
): Blueprint {
  const envResources = config.blueprintResources?.[base.id]
  const cpu = override?.cpu ?? envResources?.cpu ?? base.cpuLimit
  const hasExplicitCpu = override?.cpu !== undefined || envResources?.cpu !== undefined
  const cpuRequest = override?.cpuRequest
    ?? (override?.cpu !== undefined ? undefined : envResources?.cpuRequest)
    ?? (hasExplicitCpu ? undefined : base.cpuRequest)
  const memory = override?.memory ?? envResources?.memory ?? base.memoryLimit
  const explicitMemoryRequest = override?.memoryRequest
  const fallbackMemoryRequest = envResources?.memoryRequest ?? base.memoryRequest
  let memoryRequest = explicitMemoryRequest ?? fallbackMemoryRequest
  if (explicitMemoryRequest === undefined && memoryRequest !== undefined && memoryRequestExceedsLimit(memoryRequest, memory)) {
    memoryRequest = memory
  }
  const ephemeralStorageLimit = override?.ephemeralStorageLimit
    ?? envResources?.ephemeralStorageLimit
    ?? base.ephemeralStorageLimit
  let ephemeralStorageRequest = override?.ephemeralStorageRequest
    ?? envResources?.ephemeralStorageRequest
    ?? base.ephemeralStorageRequest
  // An inherited request never outlives a lower limit; an explicit one is rejected on save.
  if (override?.ephemeralStorageRequest === undefined && ephemeralStorageRequest !== undefined
    && ephemeralStorageLimit !== undefined
    && ephemeralStorageRequestExceedsLimit(ephemeralStorageRequest, ephemeralStorageLimit)) {
    ephemeralStorageRequest = ephemeralStorageLimit
  }
  const idleTimeoutSeconds = override?.idleTimeoutSeconds
    ?? config.blueprintIdleTimeouts?.[base.id]
    ?? base.idleTimeoutSeconds
  return {
    ...base,
    cpuLimit: cpu,
    cpuRequest,
    memoryLimit: memory,
    memoryRequest,
    ephemeralStorageRequest,
    ephemeralStorageLimit,
    idleTimeoutSeconds,
    // Keep admin prepareCommands out of the public Blueprint catalog returned
    // by /api/blueprints; SessionOrchestrator reads effective.blueprintPrepareCommands.
    prepareCommands: base.prepareCommands,
  }
}

function effectiveSignature(effective: EffectiveRuntimeSettings): string {
  return JSON.stringify({
    sandboxIdleTimeoutSeconds: effective.sandboxIdleTimeoutSeconds,
    releaseTaskSandboxesAfterTurn: effective.releaseTaskSandboxesAfterTurn,
    openSandboxWarmPoolMin: effective.openSandboxWarmPoolMin,
    openSandboxWarmPoolMax: effective.openSandboxWarmPoolMax,
    openSandboxWarmPoolMaxConcurrentCreates: effective.openSandboxWarmPoolMaxConcurrentCreates,
    openSandboxWarmPoolOverflow: effective.openSandboxWarmPoolOverflow,
    openSandboxReadyTimeoutSeconds: effective.openSandboxReadyTimeoutSeconds,
    checkpointMaxBytes: effective.checkpointMaxBytes,
    blueprintIdleTimeouts: effective.blueprintIdleTimeouts,
    blueprintPrepareCommands: effective.blueprintPrepareCommands,
    blueprints: [...effective.blueprints.values()].map(bp => ({
      id: bp.id,
      cpuLimit: bp.cpuLimit,
      cpuRequest: bp.cpuRequest ?? null,
      memoryLimit: bp.memoryLimit,
      memoryRequest: bp.memoryRequest ?? null,
      ephemeralStorageRequest: bp.ephemeralStorageRequest ?? null,
      ephemeralStorageLimit: bp.ephemeralStorageLimit ?? null,
      idleTimeoutSeconds: bp.idleTimeoutSeconds,
    })),
  })
}

export class RuntimeSettings {
  private cached?: { result: Promise<{ stored: StoredRuntimeSettings; updatedAt: string | null }>; until: number }
  private latest: EffectiveRuntimeSettings
  private latestSignature: string
  private version = 0
  private readonly listeners = new Set<(effective: EffectiveRuntimeSettings) => void>()

  constructor(private readonly config: AppConfig, private readonly store: Store) {
    this.latest = this.compute({})
    this.latestSignature = effectiveSignature(this.latest)
  }

  onChange(listener: (effective: EffectiveRuntimeSettings) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async load(): Promise<EffectiveRuntimeSettings> {
    return this.current({ fresh: true })
  }

  snapshot(): EffectiveRuntimeSettings {
    if (!this.cached || this.cached.until <= Date.now()) {
      void this.current().catch(() => {})
    }
    return this.latest
  }

  private apply(effective: EffectiveRuntimeSettings, notifyAlways = false): EffectiveRuntimeSettings {
    const sig = effectiveSignature(effective)
    const changed = sig !== this.latestSignature
    this.latest = effective
    this.latestSignature = sig
    if (changed || notifyAlways) {
      for (const listener of this.listeners) listener(this.latest)
    }
    return this.latest
  }

  async current({ fresh = false } = {}): Promise<EffectiveRuntimeSettings> {
    const readVersion = this.version
    const { stored } = await this.readRow(fresh)
    const effective = this.compute(stored)
    if (readVersion !== this.version) return this.latest
    return this.apply(effective)
  }

  async view(): Promise<RuntimeSettingsView> {
    const readVersion = this.version
    const { stored, updatedAt } = await this.readRow(true)
    const defaults = this.compute({})
    const effective = this.compute(stored)
    if (readVersion === this.version) this.apply(effective)
    const blueprints: BlueprintSettingsView[] = DEFAULT_BLUEPRINTS.map(base => {
      const override = stored.blueprints?.[base.id]
      const baseDefault = defaults.blueprints.get(base.id)!
      const defaultPrepare = defaults.blueprintPrepareCommands[base.id] ?? base.prepareCommands
      const resolved = effective.blueprints.get(base.id)!
      const effectivePrepare = effective.blueprintPrepareCommands[base.id] ?? base.prepareCommands
      return {
        id: base.id,
        name: base.name,
        description: base.description,
        defaults: {
          cpu: baseDefault.cpuLimit,
          cpuRequest: baseDefault.cpuRequest ?? null,
          memory: baseDefault.memoryLimit,
          memoryRequest: baseDefault.memoryRequest ?? null,
          ephemeralStorageRequest: baseDefault.ephemeralStorageRequest ?? null,
          ephemeralStorageLimit: baseDefault.ephemeralStorageLimit ?? null,
          idleTimeoutSeconds: baseDefault.idleTimeoutSeconds,
          prepareCommands: [...defaultPrepare],
        },
        overrides: {
          cpu: override?.cpu ?? null,
          cpuRequest: override?.cpuRequest ?? null,
          memory: override?.memory ?? null,
          memoryRequest: override?.memoryRequest ?? null,
          ephemeralStorageRequest: override?.ephemeralStorageRequest ?? null,
          ephemeralStorageLimit: override?.ephemeralStorageLimit ?? null,
          idleTimeoutSeconds: override?.idleTimeoutSeconds ?? null,
          prepareCommands: override?.prepareCommands ? [...override.prepareCommands] : null,
        },
        effective: {
          cpu: resolved.cpuLimit,
          cpuRequest: resolved.cpuRequest ?? null,
          memory: resolved.memoryLimit,
          memoryRequest: resolved.memoryRequest ?? null,
          ephemeralStorageRequest: resolved.ephemeralStorageRequest ?? null,
          ephemeralStorageLimit: resolved.ephemeralStorageLimit ?? null,
          idleTimeoutSeconds: resolved.idleTimeoutSeconds,
          prepareCommands: [...effectivePrepare],
        },
      }
    })
    return {
      sandboxIdleTimeoutSeconds: effective.sandboxIdleTimeoutSeconds,
      releaseTaskSandboxesAfterTurn: effective.releaseTaskSandboxesAfterTurn,
      openSandboxWarmPoolMin: effective.openSandboxWarmPoolMin,
      openSandboxWarmPoolMax: effective.openSandboxWarmPoolMax,
      openSandboxWarmPoolMaxConcurrentCreates: effective.openSandboxWarmPoolMaxConcurrentCreates,
      openSandboxWarmPoolOverflow: effective.openSandboxWarmPoolOverflow,
      openSandboxReadyTimeoutSeconds: effective.openSandboxReadyTimeoutSeconds,
      checkpointMaxBytes: effective.checkpointMaxBytes,
      defaults: {
        sandboxIdleTimeoutSeconds: defaults.sandboxIdleTimeoutSeconds,
        releaseTaskSandboxesAfterTurn: defaults.releaseTaskSandboxesAfterTurn,
        openSandboxWarmPoolMin: defaults.openSandboxWarmPoolMin,
        openSandboxWarmPoolMax: defaults.openSandboxWarmPoolMax,
        openSandboxWarmPoolMaxConcurrentCreates: defaults.openSandboxWarmPoolMaxConcurrentCreates,
        openSandboxWarmPoolOverflow: defaults.openSandboxWarmPoolOverflow,
        openSandboxReadyTimeoutSeconds: defaults.openSandboxReadyTimeoutSeconds,
        checkpointMaxBytes: defaults.checkpointMaxBytes,
      },
      overrides: {
        sandboxIdleTimeoutSeconds: stored.sandboxIdleTimeoutSeconds ?? null,
        releaseTaskSandboxesAfterTurn: stored.releaseTaskSandboxesAfterTurn ?? null,
        openSandboxWarmPoolMin: stored.openSandboxWarmPoolMin ?? null,
        openSandboxWarmPoolMax: stored.openSandboxWarmPoolMax ?? null,
        openSandboxWarmPoolMaxConcurrentCreates: stored.openSandboxWarmPoolMaxConcurrentCreates ?? null,
        openSandboxWarmPoolOverflow: stored.openSandboxWarmPoolOverflow ?? null,
        openSandboxReadyTimeoutSeconds: stored.openSandboxReadyTimeoutSeconds ?? null,
        checkpointMaxBytes: stored.checkpointMaxBytes ?? null,
      },
      blueprints,
      updatedAt,
    }
  }

  async save(raw: RuntimeSettingsInput): Promise<RuntimeSettingsView> {
    const parsed = RuntimeSettingsInputSchema.safeParse(raw)
    if (!parsed.success) {
      throw new RuntimeSettingsError(parsed.error.issues[0]?.message ?? "Invalid runtime settings.")
    }
    const input = parsed.data
    let savedEffective: EffectiveRuntimeSettings | undefined
    await this.store.withDirectoryLock(async tx => {
      const previous = this.parseStored((await tx.getSetting(RUNTIME_SETTINGS_KEY))?.value)
      const next: StoredRuntimeSettings = {
        ...previous,
        ...(previous.blueprints ? { blueprints: { ...previous.blueprints } } : {}),
      }
      const assign = <K extends keyof Omit<StoredRuntimeSettings, "blueprints">>(
        key: K,
        value: StoredRuntimeSettings[K] | null | undefined,
      ) => {
        if (value === undefined) return
        if (value === null) delete next[key]
        else next[key] = value
      }
      assign("sandboxIdleTimeoutSeconds", input.sandboxIdleTimeoutSeconds)
      assign("releaseTaskSandboxesAfterTurn", input.releaseTaskSandboxesAfterTurn)
      assign("openSandboxWarmPoolMin", input.openSandboxWarmPoolMin)
      assign("openSandboxWarmPoolMax", input.openSandboxWarmPoolMax)
      assign("openSandboxWarmPoolMaxConcurrentCreates", input.openSandboxWarmPoolMaxConcurrentCreates)
      assign("openSandboxWarmPoolOverflow", input.openSandboxWarmPoolOverflow)
      assign("openSandboxReadyTimeoutSeconds", input.openSandboxReadyTimeoutSeconds)
      assign("checkpointMaxBytes", input.checkpointMaxBytes)

      if (input.blueprints) {
        const blueprints = { ...(next.blueprints ?? {}) }
        for (const [id, patch] of Object.entries(input.blueprints)) {
          if (patch === null) {
            delete blueprints[id]
            continue
          }
          const current = { ...(blueprints[id] ?? {}) }
          if (patch.cpu !== undefined) {
            if (patch.cpu === null) delete current.cpu
            else current.cpu = patch.cpu
          }
          if (patch.cpuRequest !== undefined) {
            if (patch.cpuRequest === null) delete current.cpuRequest
            else current.cpuRequest = patch.cpuRequest
          }
          if (patch.memory !== undefined) {
            if (patch.memory === null) delete current.memory
            else current.memory = patch.memory
          }
          if (patch.memoryRequest !== undefined) {
            if (patch.memoryRequest === null) delete current.memoryRequest
            else current.memoryRequest = patch.memoryRequest
          }
          if (patch.ephemeralStorageRequest !== undefined) {
            if (patch.ephemeralStorageRequest === null) delete current.ephemeralStorageRequest
            else current.ephemeralStorageRequest = patch.ephemeralStorageRequest
          }
          if (patch.ephemeralStorageLimit !== undefined) {
            if (patch.ephemeralStorageLimit === null) delete current.ephemeralStorageLimit
            else current.ephemeralStorageLimit = patch.ephemeralStorageLimit
          }
          if (patch.idleTimeoutSeconds !== undefined) {
            if (patch.idleTimeoutSeconds === null) delete current.idleTimeoutSeconds
            else current.idleTimeoutSeconds = patch.idleTimeoutSeconds
          }
          if (patch.prepareCommands !== undefined) {
            if (patch.prepareCommands === null) delete current.prepareCommands
            else current.prepareCommands = patch.prepareCommands
          }
          const cleaned = cleanBlueprintOverride(current)
          if (cleaned) blueprints[id] = cleaned
          else delete blueprints[id]
        }
        if (Object.keys(blueprints).length) next.blueprints = blueprints
        else delete next.blueprints
      }

      const effective = this.compute(next)
      this.validateEffective(effective, next)
      await tx.putSetting(RUNTIME_SETTINGS_KEY, cleanStored(next))
      savedEffective = effective
    })
    this.version++
    this.cached = undefined
    if (savedEffective) this.apply(savedEffective, true)
    return this.view()
  }

  async reset(): Promise<RuntimeSettingsView> {
    await this.store.withDirectoryLock(async tx => {
      await tx.putSetting(RUNTIME_SETTINGS_KEY, null)
    })
    this.version++
    this.cached = undefined
    this.apply(this.compute({}), true)
    return this.view()
  }

  private validateEffective(effective: EffectiveRuntimeSettings, stored: StoredRuntimeSettings): void {
    if (effective.openSandboxWarmPoolMin > effective.openSandboxWarmPoolMax) {
      throw new RuntimeSettingsError("Warm pool maximum must be at least its minimum.")
    }
    const hasPrepareCommands = Object.values(effective.blueprintPrepareCommands).some(cmds => cmds.length > 0)
    if (hasPrepareCommands && !this.config.runnerBindPrivateKey) {
      throw new RuntimeSettingsError(
        "Blueprint prepare commands require MOYAI_RUNNER_BIND_PRIVATE_KEY to be configured on the server.",
      )
    }
    for (const base of DEFAULT_BLUEPRINTS) {
      const override = stored.blueprints?.[base.id]
      const resolved = effective.blueprints.get(base.id)!
      if (override?.cpuRequest !== undefined) {
        const request = cpuMillicores(override.cpuRequest)
        const limit = cpuMillicores(resolved.cpuLimit)
        if (request !== undefined && limit !== undefined && request > limit) {
          throw new RuntimeSettingsError(`CPU request for ${base.name} must not exceed its CPU limit (${resolved.cpuLimit}).`)
        }
      }
      if (override?.memoryRequest !== undefined && memoryRequestExceedsLimit(override.memoryRequest, resolved.memoryLimit)) {
        throw new RuntimeSettingsError(`Memory request for ${base.name} must not exceed its memory limit (${resolved.memoryLimit}).`)
      }
      if (override?.ephemeralStorageRequest !== undefined && resolved.ephemeralStorageLimit !== undefined
        && ephemeralStorageRequestExceedsLimit(override.ephemeralStorageRequest, resolved.ephemeralStorageLimit)) {
        throw new RuntimeSettingsError(
          `Ephemeral storage request for ${base.name} must not exceed its ephemeral storage limit (${resolved.ephemeralStorageLimit}).`,
        )
      }
    }
  }

  private readRow(fresh: boolean): Promise<{ stored: StoredRuntimeSettings; updatedAt: string | null }> {
    if (!fresh && this.cached && this.cached.until > Date.now()) return this.cached.result
    const result = this.store.getSetting(RUNTIME_SETTINGS_KEY).then(row => ({
      stored: this.parseStored(row?.value),
      updatedAt: row?.updatedAt ?? null,
    }))
    this.cached = { result, until: Date.now() + CACHE_MS }
    void result.catch(() => { if (this.cached?.result === result) this.cached = undefined })
    return result
  }

  private parseStored(value: unknown): StoredRuntimeSettings {
    const parsed = StoredRuntimeSettingsSchema.safeParse(value)
    return parsed.success ? parsed.data : {}
  }

  private compute(stored: StoredRuntimeSettings): EffectiveRuntimeSettings {
    const blueprints = new Map<string, Blueprint>()
    const blueprintIdleTimeouts: Record<string, number> = {}
    const blueprintPrepareCommands: Record<string, string[]> = {}
    for (const base of DEFAULT_BLUEPRINTS) {
      const override = stored.blueprints?.[base.id]
      const resolved = resolveBlueprint(base, this.config, override)
      blueprints.set(base.id, resolved)
      const idleOverride = override?.idleTimeoutSeconds ?? this.config.blueprintIdleTimeouts?.[base.id]
      if (idleOverride !== undefined) blueprintIdleTimeouts[base.id] = idleOverride
      const prepareOverride = override?.prepareCommands ?? this.config.blueprintPrepareCommands?.[base.id]
      if (prepareOverride !== undefined) blueprintPrepareCommands[base.id] = prepareOverride
    }
    return {
      sandboxIdleTimeoutSeconds: stored.sandboxIdleTimeoutSeconds
        ?? this.config.sandboxIdleTimeoutSeconds
        ?? DEFAULT_SANDBOX_IDLE_TIMEOUT_SECONDS,
      releaseTaskSandboxesAfterTurn: stored.releaseTaskSandboxesAfterTurn
        ?? this.config.releaseTaskSandboxesAfterTurn
        ?? false,
      openSandboxWarmPoolMin: stored.openSandboxWarmPoolMin
        ?? this.config.openSandboxWarmPoolMin
        ?? DEFAULT_WARM_POOL_MIN,
      openSandboxWarmPoolMax: stored.openSandboxWarmPoolMax
        ?? this.config.openSandboxWarmPoolMax
        ?? DEFAULT_WARM_POOL_MAX,
      openSandboxWarmPoolMaxConcurrentCreates: stored.openSandboxWarmPoolMaxConcurrentCreates
        ?? this.config.openSandboxWarmPoolMaxConcurrentCreates
        ?? DEFAULT_WARM_POOL_MAX_CONCURRENT_CREATES,
      openSandboxWarmPoolOverflow: stored.openSandboxWarmPoolOverflow
        ?? this.config.openSandboxWarmPoolOverflow
        ?? DEFAULT_WARM_POOL_OVERFLOW,
      openSandboxReadyTimeoutSeconds: stored.openSandboxReadyTimeoutSeconds
        ?? this.config.openSandboxReadyTimeoutSeconds
        ?? DEFAULT_SANDBOX_READY_TIMEOUT_SECONDS,
      checkpointMaxBytes: stored.checkpointMaxBytes
        ?? this.config.checkpointMaxBytes
        ?? DEFAULT_CHECKPOINT_MAX_BYTES,
      blueprintIdleTimeouts,
      blueprintPrepareCommands,
      blueprints,
    }
  }
}

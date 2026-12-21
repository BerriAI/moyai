import { SandboxPoolsConfigSchema, type Blueprint, type SandboxPoolsConfig } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"

export const SANDBOX_POOLS_CONFIG_KEY = "sandbox_pools_config"
export const emptySandboxPoolsConfig: SandboxPoolsConfig = { pools: [], blueprintOverrides: {} }

export async function readSandboxPoolsConfig(store: Store): Promise<SandboxPoolsConfig> {
  const setting = await store.getSetting(SANDBOX_POOLS_CONFIG_KEY)
  return setting ? SandboxPoolsConfigSchema.parse(setting.value) : emptySandboxPoolsConfig
}

export function resolveSandboxBlueprint(config: Pick<AppConfig, "sandboxImage">, blueprint: Blueprint, settings: SandboxPoolsConfig) {
  const override = Object.hasOwn(settings.blueprintOverrides, blueprint.id) ? settings.blueprintOverrides[blueprint.id] : undefined
  const defaultImageRef = blueprint.pluginSource ? blueprint.imageRef : config.sandboxImage || blueprint.imageRef
  const pool = settings.pools.find(({ id }) => id === override?.poolId)
  const placement = pool ? {
    nodePool: pool.nodePool,
    nodeSelector: { ...blueprint.placement?.nodeSelector, ...pool.nodeSelector },
    tolerations: pool.tolerations ?? blueprint.placement?.tolerations ?? [],
    runtimeClassName: pool.runtimeClassName ?? blueprint.placement?.runtimeClassName,
  } : blueprint.placement
  return { defaultImageRef, imageRef: override?.imageRef || defaultImageRef, placement }
}

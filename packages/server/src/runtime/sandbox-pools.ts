import { SandboxPoolsUpdateSchema, type Blueprint, type SandboxPoolsConfig, type SandboxPoolsUpdate } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"

export const SANDBOX_POOLS_CONFIG_KEY = "sandbox_pools_config"
export const emptySandboxPoolsConfig: SandboxPoolsConfig = { pools: [], blueprintOverrides: {} }

export async function readSandboxPoolsConfig(store: Store): Promise<SandboxPoolsUpdate> {
  const setting = await store.getSetting(SANDBOX_POOLS_CONFIG_KEY)
  return setting
    ? SandboxPoolsUpdateSchema.parse({ revision: null, ...setting.value })
    : { ...emptySandboxPoolsConfig, revision: null }
}

export function resolveSandboxBlueprint(config: Pick<AppConfig, "sandboxImage" | "azureSandbox">, blueprint: Blueprint, settings: SandboxPoolsConfig) {
  if (config.azureSandbox) {
    const imageRef = config.azureSandbox.diskImageId
    return { defaultImageRef: imageRef, imageRef, placement: undefined }
  }
  const override = Object.hasOwn(settings.blueprintOverrides, blueprint.id) ? settings.blueprintOverrides[blueprint.id] : undefined
  const keepsPluginImage = blueprint.pluginSource === "custom" && !blueprint.inheritsDefaultImage
  const defaultImageRef = keepsPluginImage ? blueprint.imageRef : config.sandboxImage || blueprint.imageRef
  const pool = settings.pools.find(({ id }) => id === override?.poolId)
  const placement = pool ? {
    nodePool: pool.nodePool,
    nodeSelector: { ...blueprint.placement?.nodeSelector, ...pool.nodeSelector },
    tolerations: pool.tolerations ?? blueprint.placement?.tolerations ?? [],
    runtimeClassName: pool.runtimeClassName ?? blueprint.placement?.runtimeClassName,
  } : blueprint.placement
  return { defaultImageRef, imageRef: override?.imageRef || defaultImageRef, placement }
}

import { DEFAULT_HARNESSES, NATIVE_DEFAULT_MODEL, workspaceDefaultModel, type HarnessModel } from "@moyai/shared"
import type { AppConfig } from "./config.js"

export function usesExistingHarness(config: Pick<AppConfig, "localWorkspace" | "localHarnessAuthIds">, harnessId: string) {
  return config.localWorkspace && config.localHarnessAuthIds.includes(harnessId)
}

/** Gateway models serve only the harnesses that do not keep their own configuration. */
export function scopeGatewayModels<T extends HarnessModel>(existing: readonly string[], models: readonly T[]): T[] {
  const harnessIds = DEFAULT_HARNESSES.map(harness => harness.id).filter(id => !existing.includes(id))
  return models.map(model => ({ ...model, harnessIds }))
}

/** Existing CLIs own their model configuration; gateway harnesses must select a model their gateway offers. */
export function localHarnessModel(config: AppConfig, harnessId: string, modelId: string, gatewayModels: readonly HarnessModel[]) {
  if (usesExistingHarness(config, harnessId)) return NATIVE_DEFAULT_MODEL
  if (modelId !== NATIVE_DEFAULT_MODEL) return modelId
  return workspaceDefaultModel(modelId, harnessId, gatewayModels) ?? config.defaultModel
}

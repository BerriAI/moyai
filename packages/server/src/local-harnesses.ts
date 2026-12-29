import { NATIVE_DEFAULT_MODEL } from "@moyai/shared"
import type { AppConfig } from "./config.js"

export function usesExistingHarness(config: Pick<AppConfig, "localWorkspace" | "localHarnessAuthIds">, harnessId: string) {
  return config.localWorkspace && config.localHarnessAuthIds.includes(harnessId)
}

/** Existing CLIs own their model configuration; gateway harnesses must select a gateway model. */
export function localHarnessModel(config: AppConfig, harnessId: string, modelId: string) {
  if (usesExistingHarness(config, harnessId)) return NATIVE_DEFAULT_MODEL
  return modelId === NATIVE_DEFAULT_MODEL ? config.defaultModel : modelId
}

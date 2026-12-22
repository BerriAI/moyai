import type { HarnessSettingsView } from "./v2-api"

export type HarnessRow = HarnessSettingsView["harnesses"][number]

export interface EffectiveStateLabel {
  label: string
  tone: "available" | "restricted" | "inherited"
}

export function effectiveGlobalState(harness: Pick<HarnessRow, "disabled">): EffectiveStateLabel {
  return harness.disabled
    ? { label: "Disabled globally", tone: "inherited" }
    : { label: "Available to all teams", tone: "available" }
}

export function effectiveRoleState(harness: Pick<HarnessRow, "disabled" | "inherited">, roleLabel: string): EffectiveStateLabel {
  if (harness.inherited) return { label: "Disabled globally (inherited)", tone: "inherited" }
  if (harness.disabled) return { label: `Restricted for ${roleLabel.toLowerCase()}s`, tone: "restricted" }
  return { label: "Available (inherited)", tone: "available" }
}

export function globalAvailabilitySummary(harnesses: ReadonlyArray<Pick<HarnessRow, "disabled">>): string {
  const total = harnesses.length
  const available = harnesses.filter(harness => !harness.disabled).length
  if (available === total) return `Effective state: all ${total} harnesses available across the organization.`
  return `Effective state: ${available} of ${total} harnesses available across the organization (${total - available} disabled globally).`
}

export function roleRestrictionSummary(
  harnesses: ReadonlyArray<Pick<HarnessRow, "disabled" | "inherited">>,
  teamName: string,
  roleLabel: string,
): string {
  const total = harnesses.length
  const available = harnesses.filter(harness => !harness.disabled).length
  const inheritedDisabled = harnesses.filter(harness => harness.inherited).length
  const roleDisabled = harnesses.filter(harness => harness.disabled && !harness.inherited).length
  const details: string[] = []
  if (inheritedDisabled > 0) details.push(`${inheritedDisabled} disabled globally`)
  if (roleDisabled > 0) details.push(`${roleDisabled} restricted for this role`)
  const breakdown = details.length ? ` (${details.join(", ")})` : ""
  return `Effective for ${teamName} · ${roleLabel}: ${available} of ${total} harnesses available${breakdown}.`
}

export function approvalModeSummary(allowYolo: boolean): string {
  return allowYolo
    ? "Effective mode: auto-approve tool requests (default)."
    : "Effective mode: ask for approval before running tools (Always allow hidden)."
}

export function piApprovalNote(allowYolo: boolean, piGloballyEnabled: boolean): string {
  if (!allowYolo && piGloballyEnabled) {
    return "Pi exception: Pi does not send tool permission requests, so it cannot pause for approval. Pi is currently available globally — disable it under Global harness availability if every tool call must be approved."
  }
  return "Pi exception: Pi does not send tool permission requests, so it cannot pause for approval. Disable Pi under Global harness availability if every tool call must be approved."
}

export function hasCustomSettings(harness: Pick<HarnessRow, "settings">): boolean {
  return Boolean(harness.settings && Object.keys(harness.settings).length > 0)
}

export function configurableHarnesses(harnesses: ReadonlyArray<HarnessRow>): {
  rows: HarnessRow[]
  customizedCount: number
  nonConfigurableCount: number
} {
  const rows = harnesses.filter(harness => Boolean(harness.settingsFile) || hasCustomSettings(harness))
  const customizedCount = harnesses.filter(hasCustomSettings).length
  const nonConfigurableCount = harnesses.length - harnesses.filter(harness => Boolean(harness.settingsFile)).length
  return { rows, customizedCount, nonConfigurableCount }
}

export type HarnessJsonValidation =
  | { error: string; settings?: undefined; keys?: undefined }
  | { error?: undefined; settings: Record<string, unknown>; keys: string[] }

export function validateHarnessConfigJson(draft: string): HarnessJsonValidation {
  let parsed: unknown
  try {
    parsed = JSON.parse(draft.trim() || "{}")
  } catch (err) {
    return { error: err instanceof SyntaxError ? `Not valid JSON: ${err.message}` : "Not valid JSON." }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { error: 'Settings must be a JSON object, like { "extraKnownMarketplaces": … }.' }
  }
  const settings = parsed as Record<string, unknown>
  return { settings, keys: Object.keys(settings) }
}

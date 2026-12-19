import { readFile } from "node:fs/promises"
import { resolve } from "node:path"

/**
 * Where each harness reads its native settings file, relative to the
 * workspace root. Harnesses without an entry ignore admin settings documents.
 */
export const HARNESS_SETTINGS_FILES: Record<string, string> = {
  "claude-code": ".claude/settings.json",
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Deep-merges the admin settings document over the existing settings. Nested
 * objects merge recursively; arrays and scalars are replaced by the admin
 * value, so a list like extraKnownMarketplaces entries stays exactly what the
 * admin configured.
 */
export function mergeSettings(existing: unknown, overrides: Record<string, unknown>): Record<string, unknown> {
  const base: Record<string, unknown> = isPlainObject(existing) ? { ...existing } : {}
  for (const [key, value] of Object.entries(overrides)) {
    base[key] = isPlainObject(value) && isPlainObject(base[key]) ? mergeSettings(base[key], value) : value
  }
  return base
}

/**
 * The workspace file write that applies an admin harness settings document,
 * or undefined when the harness has no settings file, the document is empty,
 * or the existing file is not valid JSON (left untouched rather than
 * clobbering content the merge cannot preserve).
 */
export async function harnessSettingsEntry(
  workspaceRoot: string, harnessId: string, settings: Record<string, unknown> | undefined,
): Promise<[relPath: string, content: string] | undefined> {
  const relPath = HARNESS_SETTINGS_FILES[harnessId]
  if (!relPath || !settings || Object.keys(settings).length === 0) return undefined
  let existing: unknown
  const raw = await readFile(resolve(workspaceRoot, relPath), "utf8").catch(() => undefined)
  if (raw !== undefined) {
    try {
      existing = JSON.parse(raw)
    } catch {
      return undefined
    }
  }
  return [relPath, JSON.stringify(mergeSettings(existing, settings), null, 2) + "\n"]
}

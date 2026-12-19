import { readFile } from "node:fs/promises"
import { relative, resolve, sep } from "node:path"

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
 * The workspace file write (path relative to the workspace root) that applies
 * an admin harness settings document inside settingsRoot, the directory the
 * harness starts in. Undefined when the harness has no settings file (the
 * catalog's settingsFile), the document is empty, the target escapes the
 * workspace, or the existing file is not valid JSON (left untouched rather
 * than clobbering content the merge cannot preserve).
 */
export async function harnessSettingsEntry(
  workspaceRoot: string, settingsRoot: string, relPath: string | undefined, settings: Record<string, unknown> | undefined,
): Promise<[relPath: string, content: string] | undefined> {
  if (!relPath || !settings || Object.keys(settings).length === 0) return undefined
  const root = resolve(workspaceRoot)
  const target = resolve(settingsRoot, relPath)
  if (!target.startsWith(root + sep)) return undefined
  let existing: unknown
  const raw = await readFile(target, "utf8").catch(() => undefined)
  if (raw !== undefined) {
    try {
      existing = JSON.parse(raw)
    } catch {
      return undefined
    }
  }
  return [relative(root, target), JSON.stringify(mergeSettings(existing, settings), null, 2) + "\n"]
}

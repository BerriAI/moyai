import { lstat, readFile, realpath } from "node:fs/promises"
import { dirname, relative, resolve, sep } from "node:path"
import { isDeepStrictEqual as deepEqual } from "node:util"

/**
 * Workspace-root-relative record of the admin settings document each harness
 * currently has applied, so a cleared or shrunk document can be unapplied from
 * workspaces that already received it.
 */
export const APPLIED_SETTINGS_STATE = ".moyai/harness-settings.json"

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
 * Removes values a previous admin document applied that the next document no
 * longer sets, leaving values the repository or user changed since untouched.
 */
export function stripSettings(
  existing: Record<string, unknown>, previous: Record<string, unknown>, next: Record<string, unknown>,
  originals: Record<string, unknown> = {},
): Record<string, unknown> {
  const base = { ...existing }
  for (const [key, prevValue] of Object.entries(previous)) {
    if (!(key in base)) continue
    const nextValue = next[key]
    const original = originals[key]
    if (nextValue === undefined) {
      // An abandoned subtree is removed only where it still holds exactly
      // what was applied; once the user edited any applied value inside it,
      // the whole subtree stays intact rather than being partially gutted.
      if (deepEqual(base[key], prevValue)) restoreOriginal(base, key, originals)
      else if (isPlainObject(base[key]) && isPlainObject(prevValue) && !editedSince(base[key] as Record<string, unknown>, prevValue)) {
        const stripped = removeApplied(base[key] as Record<string, unknown>, prevValue, isPlainObject(original) ? original : {})
        if (Object.keys(stripped).length === 0) delete base[key]
        else base[key] = stripped
      }
    } else if (isPlainObject(base[key]) && isPlainObject(prevValue) && isPlainObject(nextValue)) {
      base[key] = stripSettings(base[key] as Record<string, unknown>, prevValue, nextValue, isPlainObject(original) ? original : {})
    }
  }
  return base
}

/** Whether any value the previous document applied was changed since. */
function editedSince(existing: Record<string, unknown>, previous: Record<string, unknown>): boolean {
  for (const [key, prevValue] of Object.entries(previous)) {
    if (!(key in existing)) continue
    const value = existing[key]
    if (isPlainObject(value) && isPlainObject(prevValue)) {
      if (editedSince(value, prevValue)) return true
    } else if (!deepEqual(value, prevValue)) return true
  }
  return false
}

/** Removes unchanged applied values, keeping everything added since. */
function removeApplied(
  existing: Record<string, unknown>, previous: Record<string, unknown>, originals: Record<string, unknown>,
): Record<string, unknown> {
  const base = { ...existing }
  for (const [key, prevValue] of Object.entries(previous)) {
    if (!(key in base)) continue
    if (deepEqual(base[key], prevValue)) restoreOriginal(base, key, originals)
    else if (isPlainObject(base[key]) && isPlainObject(prevValue)) {
      const original = originals[key]
      const stripped = removeApplied(base[key] as Record<string, unknown>, prevValue, isPlainObject(original) ? original : {})
      if (Object.keys(stripped).length === 0) delete base[key]
      else base[key] = stripped
    }
  }
  return base
}

function restoreOriginal(base: Record<string, unknown>, key: string, originals: Record<string, unknown>) {
  if (Object.hasOwn(originals, key)) base[key] = originals[key]
  else delete base[key]
}

function overwrittenSettings(existing: unknown, overrides: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainObject(existing)) return {}
  return Object.fromEntries(Object.entries(overrides).flatMap(([key, override]) => {
    if (!Object.hasOwn(existing, key)) return []
    const value = existing[key]
    if (!isPlainObject(value) || !isPlainObject(override)) return [[key, value]]
    const originals = overwrittenSettings(value, override)
    return Object.keys(originals).length || !Object.keys(value).length ? [[key, originals]] : []
  }))
}

/**
 * The workspace-root-relative target, or undefined when it escapes the
 * workspace: lexically, through a symlinked existing ancestor, or through a
 * symlinked target file (a repository can commit `.claude` as a symlink).
 */
async function containedTarget(root: string, base: string, relPath: string): Promise<string | undefined> {
  const target = resolve(base, relPath)
  if (!target.startsWith(root + sep)) return undefined
  const rootReal = await realpath(root).catch(() => root)
  let ancestor = dirname(target)
  let ancestorReal: string | undefined
  while (ancestorReal === undefined) {
    ancestorReal = await realpath(ancestor).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return undefined
    })
    if (ancestorReal === undefined) {
      const parent = dirname(ancestor)
      if (parent === ancestor) return undefined
      ancestor = parent
    }
  }
  if (ancestorReal !== rootReal && !ancestorReal.startsWith(rootReal + sep)) return undefined
  const stats = await lstat(target).catch(() => undefined)
  if (stats?.isSymbolicLink()) return undefined
  return relative(root, target)
}

type AppliedDocument = { file: string; settings: Record<string, unknown>; originals?: Record<string, unknown> }
type AppliedState = Record<string, AppliedDocument[]>

function parseAppliedState(raw: string | undefined): AppliedState {
  if (raw === undefined) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) return {}
    const state: AppliedState = {}
    for (const [harnessId, entries] of Object.entries(parsed)) {
      const documents = (Array.isArray(entries) ? entries : [entries]).flatMap((entry: unknown): AppliedDocument[] => {
        if (!isPlainObject(entry)) return []
        const { file, settings, originals } = entry
        if (typeof file !== "string" || !isPlainObject(settings)) return []
        return [{ file, settings, ...(isPlainObject(originals) && { originals }) }]
      })
      if (documents.length) state[harnessId] = documents
    }
    return state
  } catch {
    return {}
  }
}

async function rewriteTarget(
  root: string, relPath: string,
  change: (existing: unknown) => Record<string, unknown>,
): Promise<{ write?: [relPath: string, content: string]; untouched?: true }> {
  let existing: unknown
  let raw: string | undefined
  try {
    raw = await readFile(resolve(root, relPath), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { untouched: true }
  }
  if (raw !== undefined) {
    try {
      existing = JSON.parse(raw)
    } catch {
      // Leave a hand-edited, unparseable file alone rather than clobbering
      // content the merge cannot preserve.
      return { untouched: true }
    }
  }
  const changed = change(existing)
  if (existing !== undefined && deepEqual(existing, changed)) return {}
  return { write: [relPath, JSON.stringify(changed, null, 2) + "\n"] }
}

/**
 * The workspace file writes (paths relative to the workspace root) that bring
 * the harness's settings file in settingsRoot, the directory the harness
 * starts in, in line with the admin document: applying the current document,
 * unapplying whatever a previous document set that the current one does not,
 * and recording the applied document in the workspace state file.
 */
export async function harnessSettingsWrites(
  workspaceRoot: string, settingsRoot: string, harnessId: string,
  relPath: string | undefined, settings: Record<string, unknown> | undefined,
): Promise<[relPath: string, content: string][]> {
  const root = resolve(workspaceRoot)
  // The state file gets the same containment as the settings target: a
  // workspace that replaced `.moyai` or the state file with a symlink must not
  // make the runner read or write through it. Settings still apply; only the
  // unapply bookkeeping is skipped in such a workspace.
  const stateTarget = await containedTarget(root, root, APPLIED_SETTINGS_STATE)
  const state = stateTarget
    ? parseAppliedState(await readFile(resolve(root, stateTarget), "utf8").catch(() => undefined))
    : {}
  const previous = state[harnessId] ?? []
  const next = relPath && settings && Object.keys(settings).length > 0 ? settings : undefined
  if (!previous.length && !next) return []

  const target = next ? await containedTarget(root, settingsRoot, relPath!) : undefined
  const writes: [string, string][] = []
  const applied: AppliedDocument[] = []
  let current: AppliedDocument | undefined

  for (const document of previous) {
    const previousTarget = await containedTarget(root, root, document.file)
    if (!previousTarget) continue
    if (previousTarget === target) {
      current = document
      continue
    }
    const result = await rewriteTarget(root, previousTarget, existing =>
      isPlainObject(existing) ? stripSettings(existing, document.settings, {}, document.originals) : {})
    if (result.write) writes.push(result.write)
    if (result.untouched) applied.push(document)
  }

  if (next && target) {
    let originals: Record<string, unknown> = {}
    const result = await rewriteTarget(root, target, existing => {
      const base = current && isPlainObject(existing) ? stripSettings(existing, current.settings, {}, current.originals) : existing
      originals = overwrittenSettings(base, next)
      return mergeSettings(base, next)
    })
    if (result.write) writes.push(result.write)
    if (!result.untouched) applied.push({ file: target, settings: next, ...(Object.keys(originals).length && { originals }) })
    else if (current) applied.push(current)
  }

  const nextState = { ...state }
  if (applied.length) nextState[harnessId] = applied
  else delete nextState[harnessId]
  if (stateTarget && !deepEqual(state, nextState)) {
    writes.push([stateTarget, JSON.stringify(nextState, null, 2) + "\n"])
  }
  return writes
}

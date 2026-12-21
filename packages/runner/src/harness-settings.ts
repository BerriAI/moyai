import { lstat, readFile, realpath } from "node:fs/promises"
import { dirname, relative, resolve, sep } from "node:path"

/**
 * Workspace-root-relative record of the admin settings document each harness
 * currently has applied, so a cleared or shrunk document can be unapplied from
 * workspaces that already received it.
 */
export const APPLIED_SETTINGS_STATE = ".moyai/harness-settings.json"

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const deepEqual = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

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
): Record<string, unknown> {
  const base = { ...existing }
  for (const [key, prevValue] of Object.entries(previous)) {
    if (!(key in base)) continue
    const nextValue = next[key]
    if (nextValue === undefined) {
      // An abandoned subtree is removed only where it still holds exactly
      // what was applied; once the user edited any applied value inside it,
      // the whole subtree stays intact rather than being partially gutted.
      if (deepEqual(base[key], prevValue)) delete base[key]
      else if (isPlainObject(base[key]) && isPlainObject(prevValue) && !editedSince(base[key] as Record<string, unknown>, prevValue)) {
        const stripped = removeApplied(base[key] as Record<string, unknown>, prevValue)
        if (Object.keys(stripped).length === 0) delete base[key]
        else base[key] = stripped
      }
    } else if (isPlainObject(base[key]) && isPlainObject(prevValue) && isPlainObject(nextValue)) {
      base[key] = stripSettings(base[key] as Record<string, unknown>, prevValue, nextValue)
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
function removeApplied(existing: Record<string, unknown>, previous: Record<string, unknown>): Record<string, unknown> {
  const base = { ...existing }
  for (const [key, prevValue] of Object.entries(previous)) {
    if (!(key in base)) continue
    if (deepEqual(base[key], prevValue)) delete base[key]
    else if (isPlainObject(base[key]) && isPlainObject(prevValue)) {
      const stripped = removeApplied(base[key] as Record<string, unknown>, prevValue)
      if (Object.keys(stripped).length === 0) delete base[key]
      else base[key] = stripped
    }
  }
  return base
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

type AppliedState = Record<string, { file: string; settings: Record<string, unknown> }>

function parseAppliedState(raw: string | undefined): AppliedState {
  if (raw === undefined) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) return {}
    const state: AppliedState = {}
    for (const [harnessId, entry] of Object.entries(parsed)) {
      if (!isPlainObject(entry)) continue
      const { file, settings } = entry as { file?: unknown; settings?: unknown }
      if (typeof file === "string" && isPlainObject(settings)) state[harnessId] = { file, settings }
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
  const raw = await readFile(resolve(root, relPath), "utf8").catch(() => undefined)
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
  const previous = state[harnessId]
  const next = relPath && settings && Object.keys(settings).length > 0 ? settings : undefined
  if (!previous && !next) return []

  const target = next ? await containedTarget(root, settingsRoot, relPath!) : undefined
  const previousTarget = previous ? await containedTarget(root, root, previous.file) : undefined
  const writes: [string, string][] = []
  let applied: AppliedState[string] | undefined = previous

  // Unapply the old document where the new one no longer reaches: a cleared
  // document, a harness that stopped supporting settings, or a moved target.
  if (previous && previousTarget && previousTarget !== target) {
    const result = await rewriteTarget(root, previousTarget, existing =>
      isPlainObject(existing) ? stripSettings(existing, previous.settings, {}) : {})
    if (result.write) writes.push(result.write)
    // A file hand-edited into unparseable JSON keeps its record: the applied
    // values are still in it, and a later turn can strip them once it parses.
    if (!result.untouched) applied = undefined
  }
  if (previous && !previousTarget) applied = undefined

  if (next && target) {
    const under = previous && previousTarget === target ? previous.settings : {}
    const result = await rewriteTarget(root, target, existing =>
      mergeSettings(isPlainObject(existing) ? stripSettings(existing, under, next) : existing, next))
    if (result.write) writes.push(result.write)
    // Record the document as applied only when the file now reflects it; a
    // skipped write (unparseable target) keeps the previous record instead.
    if (!result.untouched) applied = { file: target, settings: next }
  }

  const nextState = { ...state }
  if (applied) nextState[harnessId] = applied
  else delete nextState[harnessId]
  if (stateTarget && !deepEqual(state, nextState)) {
    writes.push([stateTarget, JSON.stringify(nextState, null, 2) + "\n"])
  }
  return writes
}

import { parse as parseYaml } from "yaml"
import { z } from "zod"

type Version = [number, number, number]

function parseVersion(raw: string): Version | null {
  // A prerelease or build suffix is allowed and ignored, but it has to be well formed.
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(raw.trim())
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

type Comparator = (version: Version) => boolean

const between = (low: Version, high: Version): Comparator => v => compare(v, low) >= 0 && compare(v, high) < 0

function parseComparator(raw: string): Comparator | null {
  if (raw === "*") return () => true
  const match = /^(\^|~|>=|<=|>|<|=)?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?$/.exec(raw)
  if (!match) return null
  const op = match[1] ?? "="
  const major = Number(match[2])
  const minor = match[3] === undefined || match[3] === "x" || match[3] === "*" ? undefined : Number(match[3])
  const patch = minor === undefined || match[4] === undefined || match[4] === "x" || match[4] === "*" ? undefined : Number(match[4])
  if (minor === undefined && match[4] !== undefined && /^\d+$/.test(match[4])) return null
  const low: Version = [major, minor ?? 0, patch ?? 0]
  if (op === "=") {
    if (minor === undefined) return between(low, [major + 1, 0, 0])
    if (patch === undefined) return between(low, [major, minor + 1, 0])
    return v => compare(v, low) === 0
  }
  if (op === "~") return between(low, minor === undefined ? [major + 1, 0, 0] : [major, minor + 1, 0])
  if (op === "^") {
    if (major > 0 || minor === undefined) return between(low, [major + 1, 0, 0])
    if (minor > 0 || patch === undefined) return between(low, [0, minor + 1, 0])
    return between(low, [0, 0, patch + 1])
  }
  // Plain comparisons need a full version so they mean the same thing here as in npm.
  if (minor === undefined || patch === undefined) return null
  if (op === ">=") return v => compare(v, low) >= 0
  if (op === ">") return v => compare(v, low) > 0
  if (op === "<=") return v => compare(v, low) <= 0
  return v => compare(v, low) < 0
}

function parseRange(range: string): Comparator[][] | null {
  const alternatives: Comparator[][] = []
  for (const alternative of range.split("||")) {
    const parts = alternative.trim().split(/\s+/).filter(Boolean)
    if (parts.length === 0) return null
    const comparators = parts.map(parseComparator)
    if (comparators.some(comparator => comparator === null)) return null
    alternatives.push(comparators as Comparator[])
  }
  return alternatives
}

/**
 * True when `version` is inside `range`. Supports the npm range forms plugins use:
 * `1.2.3`, `1.x`, `^1.2.0`, `~1.2.0`, `>=1.2.0 <2.0.0` and `||`. An unreadable version
 * or range is never satisfied.
 */
export function satisfiesVersionRange(version: string, range: string): boolean {
  const parsed = parseVersion(version)
  const alternatives = parseRange(range)
  if (!parsed || !alternatives) return false
  return alternatives.some(comparators => comparators.every(comparator => comparator(parsed)))
}

export const MoyaiPluginIdSchema = z.string()
  .regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "Use 2-63 lowercase letters, numbers, or hyphens.")

const EntrySchema = z.string()
  .min(1)
  .max(256)
  .regex(/\.(?:js|mjs|cjs)$/, "The entry must be a .js, .mjs or .cjs file.")
  .refine(
    entry => !entry.startsWith("/") && !entry.includes("\\") && !entry.split("/").includes(".."),
    "The entry must be a path inside the plugin folder.",
  )

/** The UI slots a plugin can ask to fill, as `ui.slot:<slot>`. */
export const MOYAI_PLUGIN_UI_SLOTS = ["session.sidePanel", "transcript.tool", "transcript.event", "nav.tab", "settings.section"] as const
const FIXED_PERMISSIONS = new Set([
  "harness.register", "hooks.before.turn", "hooks.before.tool", "hooks.after.turn", "hooks.after.tool",
  "ui.theme", "viewer.read", "session.read.meta", "session.read.transcript", "session.prompt",
])

/**
 * True for a permission a manifest may list: the names in docs/plugin-security.md, section 4. Nothing
 * is granted by listing one. An admin approves each, and the host enforces it.
 */
export function isMoyaiPluginPermission(permission: string): boolean {
  if (FIXED_PERMISSIONS.has(permission)) return true
  if (permission.startsWith("ui.slot:")) return (MOYAI_PLUGIN_UI_SLOTS as readonly string[]).includes(permission.slice("ui.slot:".length))
  if (!permission.startsWith("net.fetch:")) return false
  // Exactly an https origin: no path, query, user or wildcard, written the way the browser writes it.
  // The host is a public name ending in a letters-only label. An IP address, v4 or v6, is refused on purpose:
  // the admin approves this host by reading it, and an address does not say who receives the data.
  const origin = permission.slice("net.fetch:".length)
  if (!/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d{1,5})?$/.test(origin)) return false
  try {
    return new URL(origin).origin === origin
  } catch {
    return false
  }
}

const PermissionSchema = z.string().refine(isMoyaiPluginPermission, "Unknown permission.")

/** A panel the plugin draws in a UI slot, in a sandboxed frame on the plugin's own origin. */
const WebPanelSchema = z.object({
  /** Only the session side panel can hold a framed panel today. */
  slot: z.literal("session.sidePanel"),
  id: MoyaiPluginIdSchema,
  title: z.string().trim().min(1).max(40),
  /** The page the frame loads, relative to the folder that holds the manifest. */
  page: z.string().min(1).max(256)
    // Plain path segments only, none starting with a dot: no "..", no URL, no hidden file.
    .regex(/^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.html$/, "The page must be a .html file at a plain path inside the plugin folder."),
}).strict()
export type MoyaiPluginWebPanel = z.infer<typeof WebPanelSchema>

/** `moyai-plugin.yaml`. Every field is checked and unknown fields are refused. */
export const MoyaiPluginManifestSchema = z.object({
  apiVersion: z.literal("moyai.ai/v1"),
  kind: z.literal("MoyaiPlugin"),
  id: MoyaiPluginIdSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).default(""),
  version: z.string().trim().min(1).max(64),
  /** The range of Moyai SDK versions the plugin was written for, such as `^2.0.0`. */
  sdk: z.string().trim().min(1).max(128)
    .refine(range => parseRange(range) !== null, "Use a version range such as ^2.0.0."),
  /** The module Moyai imports, relative to the folder that holds the manifest. */
  entry: EntrySchema,
  /** What the plugin asks for. An unknown permission refuses the plugin, and nothing is granted by default. */
  permissions: z.array(PermissionSchema).max(32)
    .refine(list => new Set(list).size === list.length, "A permission is listed twice.")
    .optional(),
  /** The plugin's part in the browser. Third-party panels run in a sandboxed frame unless an admin trusts the plugin. */
  web: z.object({
    panels: z.array(WebPanelSchema).min(1).max(8)
      .refine(panels => new Set(panels.map(panel => panel.id)).size === panels.length, "Two panels have the same id."),
  }).strict().optional(),
}).strict().superRefine((manifest, context) => {
  // A panel is a use of a slot, so the manifest has to ask for that slot where an admin can see it.
  manifest.web?.panels.forEach((panel, index) => {
    if (manifest.permissions?.includes(`ui.slot:${panel.slot}`)) return
    context.addIssue({ code: "custom", path: ["web", "panels", index, "slot"], message: `List the permission ui.slot:${panel.slot} to use this slot.` })
  })
})
export type MoyaiPluginManifest = z.infer<typeof MoyaiPluginManifestSchema>

export function parseMoyaiPluginYaml(raw: string): MoyaiPluginManifest {
  const parsed = parseYaml(raw)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("moyai-plugin.yaml must contain a YAML mapping.")
  }
  return MoyaiPluginManifestSchema.parse(parsed)
}

/**
 * The SDK version a plugin's `sdk` range is checked against. A constant, not a package.json read,
 * because the packed server is one bundled file. A test keeps it equal to this package's version.
 */
export const MOYAI_SDK_VERSION = "2.0.0"

export const InstallMoyaiPluginInputSchema = z.object({
  repoUrl: z.string().trim().min(1, "Enter a Git repository URL."),
  gitRef: z.string().trim().min(1).optional(),
  subpath: z.string().trim().min(1).optional(),
}).strict()
export type InstallMoyaiPluginInput = z.infer<typeof InstallMoyaiPluginInputSchema>

/** One plugin an admin installed. The commit is pinned: the server runs that commit until an admin installs again. */
export const InstalledMoyaiPluginSchema = z.object({
  id: MoyaiPluginIdSchema,
  name: z.string(),
  description: z.string(),
  version: z.string(),
  sdk: z.string(),
  repoUrl: z.string().min(1),
  gitRef: z.string().nullable(),
  subpath: z.string().nullable(),
  commitSha: z.string().regex(/^[0-9a-f]{40}$/),
  installedBy: z.string().nullable(),
  installedAt: z.string(),
  updatedAt: z.string(),
})
export type InstalledMoyaiPlugin = z.infer<typeof InstalledMoyaiPluginSchema>

/** What happened when this server process tried to load an installed plugin. */
export interface MoyaiPluginLoadReport {
  id: string
  status: "loaded" | "failed"
  commitSha: string
  error?: string
}

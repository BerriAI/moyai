import { z } from "zod"
import { SkillName } from "./skills.js"

export function safeManagementErrorDetail(value: unknown): string | undefined {
  if (typeof value !== "string") return
  const line = value.trimStart().split(/\r\n|[\r\n\u2028\u2029]/, 1)[0].trimEnd()
  if (!line || /[\p{C}<>{}\[\]:=@\\]/u.test(line)) return
  if (/\b(?:Bearer|Basic)\s+\S|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|eyJ)[\w.-]+|\b[A-Za-z0-9_-]{24,}\b/i.test(line)) return
  return line.length > 300 ? line.slice(0, 299) + "…" : line
}

// Only these action names cross the discovery boundary. Routes and credentials
// belong to the server. A fresh LiteLLM identity is checked on each invocation.
export const resourceId = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,254}$/)
export const httpsUrl = z.string().url().refine(value => {
  try {
    const url = new URL(value)
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
  } catch { return false }
}, "Use an HTTPS URL without credentials, query or fragment.")
const version = z.string().min(1).optional()
const metadata = {
  description: z.string().nullable().optional(),
  keywords: z.array(z.string()).nullable().optional(),
  domain: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  namespace: z.string().nullable().optional(),
  homepage: httpsUrl.nullable().optional(),
  author: z.object({ name: z.string(), email: z.string().optional() }).strict().nullable().optional(),
  version,
}
const upload = z.object({ name: SkillName, ...metadata }).strict()
const source = z.object({
  url: httpsUrl, ref: z.string().optional(), path: z.string().optional(), skill: SkillName.optional(),
  git_host: z.enum(["github", "gitlab"]).optional(),
}).strict()
const archive = z.union([
  z.object({
    markdown: z.string().min(1).describe("Complete SKILL.md including YAML name and description."),
    files: z.array(z.object({ path: z.string(), text: z.string() }).strict()).max(999).optional(),
  }).strict(),
  z.object({ zip_base64: z.string().min(1) }).strict(),
])
const named = { name: SkillName }
const page = { limit: z.number().int().min(1).max(100).optional(), offset: z.number().int().nonnegative().optional() }
const submission = { submission_id: resourceId }
const revision = { ...submission, expected_revision: z.number().int().nonnegative() }
const prior = { ...named, expected_updated_at: z.string().min(1).nullable() }
const history = { ...named, version_id: resourceId }

export function operation<A extends string, T extends z.ZodRawShape>(name: A, params: T) {
  return z.object({ action: z.literal(name), ...params }).strict()
}

const read = [
  operation("list", {
    ...page, query: z.string().optional(), tag: z.string().optional(), security_scan_passed: z.boolean().optional(),
    sort_by: z.enum(["name", "download_count", "updated_at", "created_at", "created_by", "approved_by", "published_by", "security_scan_passed"]).optional(),
    sort_order: z.enum(["asc", "desc"]).optional(), enabled_only: z.boolean().optional(),
  }),
  operation("get", named),
  operation("download", named),
  operation("versions", { ...named, ...page }),
  operation("version", history),
  operation("download_version", history),
  operation("submissions", { ...page, status: z.enum(["pending_review", "approved", "rejected", "withdrawn"]).optional() }),
  operation("submission", submission),
  operation("download_submission", submission),
] as const

const write = [
  operation("upload", { archive, metadata: upload.optional(), version }),
  operation("import", { source, metadata: upload.optional(), version }),
  operation("register_reference", { metadata: upload, source: z.record(z.string()) }),
  operation("scan_archive", { archive }),
  operation("scan_source", { source }),
  operation("update", { ...prior, changes: z.object({ ...metadata, source: z.record(z.string()).optional() }).strict() }),
  operation("replace_archive", { ...named, expected_updated_at: z.string().trim().min(1), archive, version }),
  operation("refresh", { ...prior, ref: z.string().optional(), version }),
] as const

const own = [
  operation("edit_submission", { ...revision, changes: z.object(metadata).strict() }),
  operation("replace_submission_archive", { ...revision, archive, version }),
  operation("withdraw", revision),
] as const

const admin = [
  operation("publish", named),
  operation("unpublish", named),
  operation("delete", named),
  operation("restore", { ...prior, version_id: resourceId, expected_skill_id: resourceId, version }),
  operation("submission_scan", submission),
  operation("scan_submission", submission),
  operation("approve", revision),
  operation("reject", { ...revision, reason: z.string().max(2000).optional() }),
  operation("downloads", { ...named, cursor: z.string().regex(/^[1-9][0-9]{0,18}$/).optional(), limit: page.limit }),
  operation("export_downloads", named),
  operation("schedule", {}),
  operation("set_schedule", { interval_hours: z.number().int().min(1).max(168) }),
  operation("cancel_schedule", {}),
] as const

export const skillOperation = z.discriminatedUnion("action", [...read, ...write, ...own, ...admin])
export type SkillOperation = z.infer<typeof skillOperation>
export type GatewayRole = "admin" | "member" | "viewer"

export function skillActions(role: GatewayRole) {
  const actions = role === "admin" ? [...read, ...write, ...own, ...admin] : role === "member" ? [...read, ...write, ...own] : read
  return actions.map(entry => entry.shape.action.value)
}

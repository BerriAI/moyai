import { createHash } from "node:crypto"
import { SpanKind, SpanStatusCode, type Span } from "@opentelemetry/api"
import { z } from "zod"
import { AccountError } from "../auth/accounts.js"
import { SkillName, mentionText, skillNameFromTitle, type Mention, type Skill, type SkillDetail, type SkillDraft, type SkillPage, type SkillPublication, type SkillRef } from "@moyai/shared"
import { buildSkillArchive, pluginSkillArchive, readSkillArchive, readSkillZip } from "@moyai/shared/skill-archive"
import { injectTraceHeaders, withSpan } from "../telemetry.js"
import { readGatewayErrorText } from "./errors.js"
import { RenewalUnavailable, SignInRequired, type DelegatedGatewayLogin, type LoginRef } from "./login.js"

const root = "/skill-hub/skills"
const SAFE_IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
type SkillAction = "search" | "lookup" | "archive" | "publish"

function errorCode(error: unknown): string | undefined {
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; depth < 4 && current && typeof current === "object" && !seen.has(current); depth++) {
    seen.add(current)
    const code = "code" in current ? (current as { code?: unknown }).code : undefined
    if (typeof code === "string" && SAFE_IDENTIFIER.test(code)) return code
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined
  }
  return undefined
}

function recordGatewayFailure(
  span: Span,
  action: SkillAction,
  source: "local" | "upstream",
  error: unknown,
  responseStatus?: number,
) {
  const name = error instanceof DOMException ? error.name : error instanceof Error ? error.constructor.name : ""
  const type = responseStatus !== undefined && responseStatus >= 400
    ? "HTTPError"
    : SAFE_IDENTIFIER.test(name) ? name : "UnknownError"
  const candidate = (responseStatus !== undefined && responseStatus >= 400 ? responseStatus : undefined)
    ?? (error instanceof Error && "statusCode" in error ? error.statusCode : undefined)
  const status = typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 400 && candidate <= 599
    ? candidate : undefined
  const code = errorCode(error)
  span.setAttributes({
    "error.type": type,
    "moyai.gateway.error_source": source,
    ...(status === undefined ? {} : { "moyai.gateway.error_status": status }),
    ...(code === undefined ? {} : { "moyai.gateway.error_code": code }),
  })
  console.warn("LiteLLM Skills Hub request failed", {
    action,
    source,
    type,
    ...(status === undefined ? {} : { status }),
    ...(code === undefined ? {} : { code }),
  })
}
const metadata = z.object({
  id: z.string().min(1),
  name: SkillName,
  version: z.string().nullish(),
  updated_at: z.string().nullish(),
  description: z.string().nullish(),
  visibility: z.enum(["private", "public"]),
  content_url: z.string().nullish(),
  download_url: z.string().nullish(),
}).transform(item => {
  const pluginDigest = !item.content_url && item.download_url
    ? new RegExp(`/claude-code/plugins/${item.name}/archive/([a-f0-9]{64})\\.zip$`).exec(item.download_url)?.[1]
    : undefined
  const skill: Skill = {
    id: item.id, name: item.name, version: item.version ?? null, updatedAt: item.updated_at ?? null,
    description: item.description ?? "", visibility: item.visibility,
    portable: Boolean((item.content_url && item.download_url) || pluginDigest),
  }
  return { skill, pluginDigest }
})
const page = z.object({ skills: z.array(z.unknown()), next_offset: z.number().int().nonnegative().nullable() })
function archiveErrorDetail(body: string): unknown {
  try {
    return (JSON.parse(body) as { detail?: unknown } | null)?.detail
  } catch {
    return undefined
  }
}

class HubError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message) }
}
const changed = () => new HubError(409, "This skill changed. Refresh Skills and select it again.")

function sameVersion(a: SkillRef, b: SkillRef) {
  return a.id === b.id && a.version === b.version && a.updatedAt === b.updatedAt
}

// Repeated mentions load once. Keep a previewed digest even if a later menu
// selection only carries metadata, and never silently replace a revision.
export function selectedSkills(mentions: Mention[]) {
  const skills = new Map<string, SkillRef>()
  for (const item of mentions) {
    if (item.kind !== "skill") continue
    const { skill } = item
    const previous = skills.get(skill.name)
    if (previous && (!sameVersion(previous, skill) || (previous.digest && skill.digest && previous.digest !== skill.digest))) throw changed()
    if (!previous?.digest) skills.set(skill.name, skill)
  }
  return [...skills.values()]
}

export class SkillsHub {
  constructor(private readonly login?: DelegatedGatewayLogin) {}

  private async get<T>(
    auth: LoginRef,
    path: string,
    read: (response: Response, span: Span) => Promise<T>,
    action: SkillAction,
    skillName?: string,
  ): Promise<T> {
    if (!this.login) throw new HubError(403, "Sign in with a linked LiteLLM account to use skills.")
    const login = this.login
    return withSpan(
      "moyai.gateway.skills",
      { "moyai.skills.action": action, "moyai.skills.name": skillName, "moyai.user_id": auth.userId },
      async (span) => {
        let upstream = false
        let responseStatus: number | undefined
        const signal = AbortSignal.timeout(15_000)
        try {
          const response = await login.request(auth.userId, path, {
            headers: injectTraceHeaders(), signal,
          }, auth.revision, () => {
            signal.throwIfAborted()
            upstream = true
          })
          upstream = true
          span.setAttribute("http.response.status_code", response.status)
          if (response.ok) return await read(response, span)
          responseStatus = response.status
          if (response.status === 404 && action === "archive") {
            const body = await readGatewayErrorText(response.body)
            const detail = archiveErrorDetail(body)
            if (typeof detail === "string" && /no stored .*archive/i.test(detail)) {
              span.setAttributes({ "error.type": "SkillArchiveMissing", "moyai.gateway.error_source": "upstream", "moyai.gateway.error_status": 422 })
              throw new HubError(422, "This skill has no downloadable SKILL.md in LiteLLM.")
            }
          } else {
            await response.body?.cancel()
          }
          // A Hub-specific denial must not sign the user out of the entire app.
          if (response.status === 401 || response.status === 403) throw new HubError(403, "Your LiteLLM account doesn’t have access to these skills.")
          if (response.status === 404) throw new HubError(404, action === "search" ? "Skills Hub is unavailable on this gateway." : "This skill is no longer available.")
          if (response.status === 429) throw new HubError(429, "Skills Hub is busy. Try again in a moment.")
          recordGatewayFailure(span, action, "upstream", undefined, response.status)
        } catch (error) {
          if (error instanceof RenewalUnavailable) {
            span.setAttributes({
              "error.type": "RenewalUnavailable",
              "moyai.gateway.error_source": "local",
              "moyai.gateway.error_status": error.statusCode,
            })
            throw error
          }
          if (error instanceof SignInRequired || error instanceof HubError || error instanceof AccountError) throw error
          recordGatewayFailure(span, action, upstream ? "upstream" : "local", error, responseStatus)
        }
        throw new HubError(502, "Couldn’t load skills from LiteLLM. Try again.")
      },
      { kind: SpanKind.CLIENT },
    )
  }

  private async auth(userId: string): Promise<LoginRef> {
    if (!this.login) throw new HubError(403, "Sign in with a linked LiteLLM account to use skills.")
    const { revision } = await this.login.account(userId)
    return { userId, revision }
  }

  async list(userId: string, query: string, offset: number, revision?: string): Promise<SkillPage> {
    const params = new URLSearchParams({ query, offset: String(offset) })
    return this.get(revision ? { userId, revision } : await this.auth(userId), `${root}?${params}`, async response => {
      const { skills, next_offset } = page.parse(await response.json())
      // A legacy plugin with a non-portable name shouldn't hide valid skills.
      const entries = skills.flatMap(item => {
        const parsed = metadata.safeParse(item)
        return parsed.success ? [parsed.data.skill] : []
      })
      return { skills: entries, nextOffset: next_offset }
    }, "search")
  }

  private async lookup(auth: LoginRef, name: string) {
    return this.get(auth, `${root}/${SkillName.parse(name)}`, async (response, span) => {
      const { skill, pluginDigest } = metadata.parse(await response.json())
      if (skill.name !== name) throw changed()
      if (!skill.portable) {
        span.setAttributes({ "error.type": "SkillNotPortable", "moyai.gateway.error_status": 422 })
        throw new HubError(422, "This skill has no downloadable SKILL.md in LiteLLM.")
      }
      return { skill, pluginDigest }
    }, "lookup", name)
  }

  private async verify(auth: LoginRef, ref: SkillRef) {
    const current = await this.lookup(auth, ref.name)
    if (!sameVersion(current.skill, ref)) throw changed()
    return current
  }

  async select(userId: string, text: string, mentions: Mention[] = []) {
    let cursor = 0
    for (const item of mentions) {
      const label = mentionText(item)
      if (item.start < cursor || !text.startsWith(label, item.start)) throw new HubError(400, "Invalid message mention.")
      cursor = item.start + label.length
    }
    if (!mentions.length) return
    const skills = selectedSkills(mentions)
    if (!skills.length) return this.login ? { mentions } : undefined
    const auth = await this.auth(userId)
    for (const skill of skills) await this.verify(auth, skill)
    return { mentions, loginRevision: auth.revision }
  }

  async archive(auth: LoginRef, selection: string | SkillRef) {
    const current = typeof selection === "string" ? await this.lookup(auth, selection) : await this.verify(auth, selection)
    return this.download(auth, current, typeof selection === "string" ? undefined : selection.digest)
  }

  private async download(auth: LoginRef, { skill, pluginDigest }: { skill: Skill; pluginDigest?: string }, expected?: string) {
    const path = pluginDigest ? `/claude-code/plugins/${skill.name}/archive/${pluginDigest}.zip` : `${root}/${skill.name}/archive`
    let zip = await this.get(auth, path, readSkillZip, "archive", skill.name)
    // A grant may have been revoked or a new version published while queued.
    const latest = await this.verify(auth, skill)
    if (latest.pluginDigest !== pluginDigest) throw changed()
    if (pluginDigest) {
      if (digest(zip) !== pluginDigest) throw changed()
      try {
        zip = await pluginSkillArchive(zip, skill.name)
      } catch {
        throw new HubError(422, "This plugin needs one valid skill or a skill matching the plugin name.")
      }
    }
    if (expected && digest(zip) !== expected) throw changed()
    return zip
  }

  async publish(userId: string, draft: SkillDraft): Promise<SkillPublication> {
    if (!this.login) throw new HubError(403, "Sign in with a linked LiteLLM account to use skills.")
    const login = this.login
    const auth = await this.auth(userId)
    const name = SkillName.parse(skillNameFromTitle(draft.title))
    const description = (draft.description || draft.title).replace(/\s+/g, " ").trim()
    const instructions = `---\nname: ${name}\ndescription: ${description}\n---\n\n${draft.markdown.trim()}\n`
    const body = new FormData()
    body.set("metadata", JSON.stringify({ name, description }))
    body.set("file", new Blob([new Uint8Array(buildSkillArchive({ "SKILL.md": instructions }))], { type: "application/zip" }), `${name}.zip`)
    const outcome = await withSpan(
      "moyai.gateway.skills",
      { "moyai.skills.action": "publish", "moyai.skills.name": name, "moyai.user_id": auth.userId },
      async (span): Promise<{ ok: true; publication: SkillPublication } | { ok: false; status: number; message: string }> => {
        let upstream = false
        let response: Response
        const signal = AbortSignal.timeout(30_000)
        try {
          response = await login.request(auth.userId, `${root}/upload`, {
            method: "POST", body, headers: injectTraceHeaders(), signal,
          }, auth.revision, () => {
            signal.throwIfAborted()
            upstream = true
          })
          upstream = true
        } catch (error) {
          if (error instanceof RenewalUnavailable) {
            span.setAttributes({
              "error.type": "RenewalUnavailable",
              "moyai.gateway.error_source": "local",
              "moyai.gateway.error_status": error.statusCode,
            })
            throw error
          }
          if (error instanceof SignInRequired || error instanceof AccountError) throw error
          recordGatewayFailure(span, "publish", upstream ? "upstream" : "local", error)
          throw new HubError(502, "Couldn’t reach LiteLLM to save this skill. Try again.")
        }
        span.setAttribute("http.response.status_code", response.status)
        if (response.status === 401 || response.status === 403) { await response.body?.cancel(); throw new HubError(403, "Your LiteLLM account can’t publish skills.") }
        if (response.status === 404) { await response.body?.cancel(); throw new HubError(404, "Skills Hub is unavailable on this gateway.") }
        if (response.status === 429) { await response.body?.cancel(); throw new HubError(429, "Skills Hub is busy. Try again in a moment.") }
        const payload: unknown = await response.json().catch(() => null)
        if (!response.ok) {
          if (response.status >= 500) {
            recordGatewayFailure(span, "publish", "upstream", undefined, response.status)
          } else {
            span.setAttributes({
              "error.type": "HTTPError",
              "moyai.gateway.error_source": "upstream",
              "moyai.gateway.error_status": response.status,
            })
          }
          span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${response.status}` })
          const detail = payload && typeof payload === "object" && "detail" in payload ? (payload as { detail: unknown }).detail : null
          return {
            ok: false,
            status: response.status >= 500 ? 502 : 422,
            message: typeof detail === "string" ? detail : "LiteLLM rejected this skill. Try again.",
          }
        }
        const skill = metadata.safeParse(payload)
        // Admins publish straight to the registry; other accounts get a pending submission.
        return {
          ok: true,
          publication: skill.success ? { skill: skill.data.skill, pending: false } : { skill: null, pending: true },
        }
      },
      { kind: SpanKind.CLIENT },
    )
    if (!outcome.ok) throw new HubError(outcome.status, outcome.message)
    return outcome.publication
  }

  async inspect(userId: string, name: string): Promise<SkillDetail> {
    const auth = await this.auth(userId)
    const current = await this.lookup(auth, name)
    const zip = await this.download(auth, current)
    try {
      const preview = await readSkillArchive(zip)
      return { skill: { ...current.skill, digest: digest(zip) }, ...preview }
    } catch {
      throw new HubError(422, "This skill needs a valid ZIP with SKILL.md at its root.")
    }
  }
}

function digest(content: Buffer) {
  return createHash("sha256").update(content).digest("hex")
}

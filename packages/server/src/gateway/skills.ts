import { createHash } from "node:crypto"
import { SpanKind, SpanStatusCode, type Span } from "@opentelemetry/api"
import { z } from "zod"
import { AccountError } from "../auth/accounts.js"
import { SkillName, mentionText, skillNameFromTitle, type Mention, type Skill, type SkillDetail, type SkillDraft, type SkillPage, type SkillPublication, type SkillRef } from "@moyai/shared"
import { buildSkillArchive, readSkillArchive, readSkillZip } from "@moyai/shared/skill-archive"
import { injectTraceHeaders, withSpan } from "../telemetry.js"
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
}).transform((item): Skill => ({
  id: item.id, name: item.name, version: item.version ?? null, updatedAt: item.updated_at ?? null,
  description: item.description ?? "", visibility: item.visibility,
  // Only managed Agent Skills expose both. Never follow a registry-supplied URL.
  portable: Boolean(item.content_url && item.download_url),
}))
// The hub keeps one skill per name, so a personal override of `name` is stored as
// `name--<key>`. The key only finds the entry. The hub's record of who created it
// decides whose it is, so a skill someone else publishes under that name is ignored.
const OVERRIDE = /^(.+)--([a-f0-9]{12})$/
const authorship = z.object({ created_by: z.string().min(1) })
interface Caller extends LoginRef {
  layer?: { key: string; owns: (gatewayUserId: string) => boolean }
}

function overriddenName(caller: Caller, name: string, item: unknown) {
  const match = OVERRIDE.exec(name)
  if (!match || match[2] !== caller.layer?.key) return undefined
  const author = authorship.safeParse(item)
  return author.success && caller.layer.owns(author.data.created_by) ? match[1] : undefined
}

const page = z.object({ skills: z.array(z.unknown()), next_offset: z.number().int().nonnegative().nullable() })

class HubError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message) }
}
const changed = () => new HubError(409, "This skill changed. Refresh Skills and select it again.")
const gone = () => new HubError(404, "This skill is no longer available.")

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
    // What a 404 means when the caller expects that the skill may not exist.
    absent?: () => T,
  ): Promise<T> {
    if (!this.login) throw new HubError(403, "Sign in with a linked LiteLLM account to use skills.")
    const login = this.login
    return withSpan(
      "moyai.gateway.skills",
      { "moyai.skills.action": action, "moyai.user_id": auth.userId },
      async (span) => {
        let upstream = false
        let responseStatus: number | undefined
        const signal = AbortSignal.timeout(15_000)
        try {
          const response = await login.request(auth.userId, root + path, {
            headers: injectTraceHeaders(), signal,
          }, auth.revision, () => {
            signal.throwIfAborted()
            upstream = true
          })
          upstream = true
          span.setAttribute("http.response.status_code", response.status)
          if (response.ok) return await read(response, span)
          responseStatus = response.status
          await response.body?.cancel()
          // A Hub-specific denial must not sign the user out of the entire app.
          if (response.status === 401 || response.status === 403) throw new HubError(403, "Your LiteLLM account doesn’t have access to these skills.")
          if (response.status === 404) {
            if (absent) return absent()
            if (path.startsWith("/")) throw gone()
            throw new HubError(404, "Skills Hub is unavailable on this gateway.")
          }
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

  private async caller(userId: string, revision?: string): Promise<Caller> {
    if (!this.login) throw new HubError(403, "Sign in with a linked LiteLLM account to use skills.")
    const account = await this.login.account(userId, revision)
    const { subject } = account.user
    const owns = subject ? await this.login.gatewayUserMatcher?.(account.user) : undefined
    return {
      userId, revision: revision ?? account.revision,
      ...(subject && owns && { layer: { key: createHash("sha256").update(subject).digest("hex").slice(0, 12), owns } }),
    }
  }

  private async page(caller: Caller, params: Record<string, string>): Promise<SkillPage> {
    return this.get(caller, `?${new URLSearchParams(params)}`, async response => {
      const { skills, next_offset } = page.parse(await response.json())
      // A legacy plugin with a non-portable name shouldn't hide valid skills.
      const entries = skills.flatMap((item): Skill[] => {
        const parsed = metadata.safeParse(item)
        if (!parsed.success) return []
        const skill = parsed.data
        if (!caller.layer || !OVERRIDE.test(skill.name)) return [skill]
        // Another person's override is never listed, whatever the hub lets this account see.
        const name = overriddenName(caller, skill.name, item)
        return name ? [{ ...skill, name, override: skill.name }] : []
      })
      return { skills: entries, nextOffset: next_offset }
    }, "search")
  }

  async list(userId: string, query: string, offset: number, revision?: string): Promise<SkillPage> {
    const caller = await this.caller(userId, revision)
    const { layer } = caller
    // The hub matches a query against names, so this finds every override this person saved.
    const [found, mine] = await Promise.all([
      this.page(caller, { query, offset: String(offset) }),
      layer ? this.page(caller, { query: `--${layer.key}`, offset: "0", limit: "100" }) : undefined,
    ])
    if (!mine) return found
    // One entry per name: the override stands in for the shared skill wherever it is listed.
    const overridden = new Set(mine.skills.flatMap(skill => skill.override ? [skill.name] : []))
    return { skills: found.skills.filter(skill => skill.override || !overridden.has(skill.name)), nextOffset: found.nextOffset }
  }

  // With `override`, the entry counts only when it is this person's own, and a missing one is not an error.
  private async entry(auth: Caller, name: string, override: boolean) {
    return this.get<Skill | undefined>(auth, `/${SkillName.parse(name)}`, async (response, span) => {
      const item: unknown = await response.json()
      const skill = metadata.parse(item)
      if (skill.name !== name) throw changed()
      const base = override ? overriddenName(auth, name, item) : undefined
      if (override && !base) return undefined
      if (!skill.portable) {
        span.setAttributes({ "error.type": "SkillNotPortable", "moyai.gateway.error_status": 422 })
        throw new HubError(422, "This skill has no downloadable SKILL.md in LiteLLM.")
      }
      return base ? { ...skill, name: base, override: name } : skill
    }, "lookup", override ? () => undefined : undefined)
  }

  private async lookup(auth: Caller, name: string) {
    const skill = await this.entry(auth, name, false)
    if (!skill) throw gone()
    return skill
  }

  // The person's own override of a skill, when they have saved one.
  private async override(caller: Caller, name: string) {
    if (!caller.layer) return undefined
    // Overrides answer to the shared name only, so nobody can load one by its stored name.
    if (OVERRIDE.test(name)) throw gone()
    return this.entry(caller, `${name}--${caller.layer.key}`, true)
  }

  private async resolve(caller: Caller, name: string) {
    return await this.override(caller, name) ?? await this.lookup(caller, name)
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
    const caller = await this.caller(userId)
    for (const skill of skills) {
      if (!sameVersion(await this.resolve(caller, skill.name), skill)) throw changed()
    }
    return { mentions, loginRevision: caller.revision }
  }

  async archive(auth: LoginRef, selection: string | SkillRef) {
    const caller = await this.caller(auth.userId, auth.revision)
    const name = typeof selection === "string" ? selection : selection.name
    const mine = await this.override(caller, name)
    const ref = typeof selection === "string" ? mine ?? await this.lookup(caller, name) : selection
    // A selection made before the override existed must be picked again, not silently swapped.
    if (mine && !sameVersion(mine, ref)) throw changed()
    return this.download(caller, mine?.override ?? name, ref)
  }

  private async download(caller: Caller, stored: string, ref: SkillRef) {
    const zip = await this.get(caller, `/${SkillName.parse(stored)}/archive`, readSkillZip, "archive")
    // A grant may have been revoked or a new version published while queued.
    const current = await this.entry(caller, stored, stored !== ref.name)
    if (!current || !sameVersion(current, ref)) throw changed()
    if (ref.digest && digest(zip) !== ref.digest) throw changed()
    return zip
  }

  async publish(userId: string, draft: SkillDraft): Promise<SkillPublication> {
    if (!this.login) throw new HubError(403, "Sign in with a linked LiteLLM account to use skills.")
    const login = this.login
    const auth = await this.caller(userId)
    const base = SkillName.parse(skillNameFromTitle(draft.title))
    if (draft.override && !auth.layer) throw new HubError(422, "Personal overrides need your own LiteLLM sign-in.")
    const name = draft.override && auth.layer ? `${base}--${auth.layer.key}` : base
    const description = (draft.description || draft.title).replace(/\s+/g, " ").trim()
    const instructions = `---\nname: ${name}\ndescription: ${description}\n---\n\n${draft.markdown.trim()}\n`
    const body = new FormData()
    body.set("metadata", JSON.stringify({ name, description }))
    body.set("file", new Blob([new Uint8Array(buildSkillArchive({ "SKILL.md": instructions }))], { type: "application/zip" }), `${name}.zip`)
    const outcome = await withSpan(
      "moyai.gateway.skills",
      { "moyai.skills.action": "publish", "moyai.user_id": auth.userId },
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
          // The hub refuses a second skill under one name. Offer the person their own layer instead.
          if (response.status === 409 && auth.layer && typeof detail === "string" && detail.includes("already exists")) {
            return {
              ok: false, status: 409,
              message: draft.override
                ? `You already have a personal override of “${base}”, stored as “${name}”. Update that skill instead.`
                : `A skill named “${base}” already exists. Save yours as a personal override to use it in its place.`,
            }
          }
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
          publication: skill.success
            ? { skill: name === base ? skill.data : { ...skill.data, name: base, override: name }, pending: false }
            : { skill: null, pending: true },
        }
      },
      { kind: SpanKind.CLIENT },
    )
    if (!outcome.ok) throw new HubError(outcome.status, outcome.message)
    return outcome.publication
  }

  async inspect(userId: string, name: string): Promise<SkillDetail> {
    const caller = await this.caller(userId)
    const skill = await this.resolve(caller, name)
    const zip = await this.download(caller, skill.override ?? name, skill)
    try {
      const preview = await readSkillArchive(zip)
      return { skill: { ...skill, digest: digest(zip) }, ...preview }
    } catch {
      throw new HubError(422, "This skill needs a valid ZIP with SKILL.md at its root.")
    }
  }
}

function digest(content: Buffer) {
  return createHash("sha256").update(content).digest("hex")
}

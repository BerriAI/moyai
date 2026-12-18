import { createHash } from "node:crypto"
import { z } from "zod"
import { SkillName, mentionText, type Mention, type Skill, type SkillDetail, type SkillPage, type SkillRef } from "@moyai/shared"
import { buildSkillZip, readSkillArchive, readSkillZip } from "@moyai/shared/skill-archive"
import { injectTraceHeaders } from "../telemetry.js"
import { SignInRequired, type DelegatedGatewayLogin, type LoginRef } from "./login.js"

const root = "/skill-hub/skills"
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
const page = z.object({ skills: z.array(z.unknown()), next_offset: z.number().int().nonnegative().nullable() })
const submission = z.object({ status: z.string().nullish() })

export interface SkillDraft { name: string; description: string; instructions: string }

// Values stay on one quoted line so the manifest parses as YAML frontmatter.
export function skillManifest({ name, description, instructions }: SkillDraft) {
  const line = (text: string) => JSON.stringify(text.replace(/\s+/g, " ").trim())
  return `---\nname: ${line(name)}\ndescription: ${line(description)}\n---\n\n${instructions.trim()}\n`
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

  private async get<T>(auth: LoginRef, path: string, read: (response: Response) => Promise<T>): Promise<T> {
    try {
      if (!this.login) throw new HubError(403, "Sign in with a linked LiteLLM account to use skills.")
      const response = await this.login.request(auth.userId, root + path, {
        headers: injectTraceHeaders(), signal: AbortSignal.timeout(15_000),
      }, auth.revision)
      if (response.ok) return await read(response)
      await response.body?.cancel()
      // A Hub-specific denial must not sign the user out of the entire app.
      if (response.status === 401 || response.status === 403) throw new HubError(403, "Your LiteLLM account doesn’t have access to these skills.")
      if (response.status === 404) throw new HubError(404, path.startsWith("/") ? "This skill is no longer available." : "Skills Hub is unavailable on this gateway.")
      if (response.status === 429) throw new HubError(429, "Skills Hub is busy. Try again in a moment.")
    } catch (error) {
      if (error instanceof SignInRequired || error instanceof HubError) throw error
    }
    throw new HubError(502, "Couldn’t load skills from LiteLLM. Try again.")
  }

  private async auth(userId: string): Promise<LoginRef> {
    if (!this.login) throw new HubError(403, "Sign in with a linked LiteLLM account to use skills.")
    const { revision } = await this.login.account(userId)
    return { userId, revision }
  }

  async list(userId: string, query: string, offset: number, revision?: string): Promise<SkillPage> {
    const params = new URLSearchParams({ query, offset: String(offset) })
    return this.get(revision ? { userId, revision } : await this.auth(userId), `?${params}`, async response => {
      const { skills, next_offset } = page.parse(await response.json())
      // A legacy plugin with a non-portable name shouldn't hide valid skills.
      const entries = skills.flatMap(item => {
        const parsed = metadata.safeParse(item)
        return parsed.success ? [parsed.data] : []
      })
      return { skills: entries, nextOffset: next_offset }
    })
  }

  private async lookup(auth: LoginRef, name: string) {
    const skill = await this.get(auth, `/${SkillName.parse(name)}`, async response => metadata.parse(await response.json()))
    if (skill.name !== name) throw changed()
    if (!skill.portable) throw new HubError(422, "This skill has no downloadable SKILL.md in LiteLLM.")
    return skill
  }

  private async verify(auth: LoginRef, ref: SkillRef) {
    const current = await this.lookup(auth, ref.name)
    if (!sameVersion(current, ref)) throw changed()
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
    const ref = typeof selection === "string" ? await this.lookup(auth, selection) : selection
    const zip = await this.get(auth, `/${SkillName.parse(ref.name)}/archive`, readSkillZip)
    // A grant may have been revoked or a new version published while queued.
    await this.verify(auth, ref)
    if (ref.digest && digest(zip) !== ref.digest) throw changed()
    return zip
  }

  // Admin accounts publish immediately; LiteLLM queues everyone else for review.
  async submit(auth: LoginRef, draft: SkillDraft) {
    if (!this.login) throw new HubError(403, "Sign in with a linked LiteLLM account to use skills.")
    const name = SkillName.parse(draft.name)
    const zip = buildSkillZip({ "SKILL.md": skillManifest(draft) })
    try {
      await readSkillArchive(zip) // The bounds the hub and the sandbox enforce.
    } catch {
      throw new HubError(422, "The skill is empty or exceeds LiteLLM’s archive size limit.")
    }
    const form = new FormData()
    form.append("file", new Blob([new Uint8Array(zip)], { type: "application/zip" }), `${name}.zip`)
    form.append("metadata", JSON.stringify({ name, description: draft.description.replace(/\s+/g, " ").trim() }))
    try {
      const response = await this.login.request(auth.userId, `${root}/upload`, {
        method: "POST", body: form, headers: injectTraceHeaders(), signal: AbortSignal.timeout(30_000),
      }, auth.revision)
      if (response.ok) {
        const { status } = submission.parse(await response.json().catch(() => ({})))
        return status === "pending_review"
          ? `Submitted /${name} for review. A LiteLLM admin publishes it from the Skills page.`
          : `Published /${name} to the Skills Hub.`
      }
      await response.body?.cancel()
      if (response.status === 401 || response.status === 403) throw new HubError(403, "Your LiteLLM account can’t publish skills.")
      if (response.status === 404) throw new HubError(404, "Skills Hub is unavailable on this gateway.")
      if (response.status === 409) throw new HubError(409, `A different /${name} already exists. Pick another name.`)
      if (response.status === 429) throw new HubError(429, "Skills Hub is busy. Try again in a moment.")
    } catch (error) {
      if (error instanceof SignInRequired || error instanceof HubError) throw error
    }
    throw new HubError(502, "Couldn’t publish the skill to LiteLLM. Try again.")
  }

  async inspect(userId: string, name: string): Promise<SkillDetail> {
    const auth = await this.auth(userId)
    const skill = await this.lookup(auth, name)
    const zip = await this.archive(auth, skill)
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

import { z } from "zod"
import { KnowledgeEntry, KnowledgePage, type KnowledgeResult, type KnowledgeSkips, type KnowledgeSpace } from "@moyai/shared"
import { AccountError } from "../auth/accounts.js"
import { canUseBot } from "../runtime/bot-access.js"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway } from "./litellm.js"
import { botStore } from "../plugins/bots/store.js"

type Request = (path: string, init: RequestInit) => Promise<Response>
type Scope = KnowledgeSpace["scope"]
type Filters = { scope?: Scope; scope_id?: string; query?: string; page?: number; page_size?: number }
const forbidden = () => new AccountError("This knowledge is unavailable or read-only.", 403)
// The memory store refused these arguments. The web routes answer as they do
// for an outage; the tools tell the agent to change the request.
export class KnowledgeRejected extends AccountError {
  constructor() { super("Couldn’t reach LiteLLM memory. Try again.", 502) }
}
const legacy = z.object({ memories: z.array(z.unknown()), spaces: z.never().optional() })
const problem = z.object({ detail: z.string().optional(), error: z.object({ message: z.string() }).optional() })
const setup = z.object({ setup: z.enum(["upgrade", "enable"]) })
const memory = "/v1/memory"
const maxPageSize = 500
const noSkips: KnowledgeSkips = { team: false, entries: [] }

async function send(request: Request, path: string, method = "GET", input?: object) {
  const response = await request(path, {
    method, signal: AbortSignal.timeout(10000), headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  })
  const data = await response.json().catch(() => null)
  // Every refusal below reaches the caller as one of three messages. The status rides on the error so a
  // caller that reports the failure can record the cause, and a handled refusal records nothing.
  const refused = (error: AccountError) => Object.assign(error, { upstreamStatus: response.status })
  if (path.startsWith(memory + "?")) {
    if (response.status === 404 || (response.ok && legacy.safeParse(data).success)) return { setup: "upgrade" }
    const error = problem.safeParse(data).data
    if (response.status === 403 && [error?.detail, error?.error?.message].includes(
      "Content search requires a gateway user or an authenticated agent.",
    )) return { setup: "enable" }
  }
  if ([401, 403, 404].includes(response.status)) throw refused(forbidden())
  if (response.status === 400 || response.status === 422) throw refused(new KnowledgeRejected())
  if (!response.ok) throw refused(new AccountError("Couldn’t reach LiteLLM memory. Try again.", 502))
  return data
}

export async function knowledgeFor(store: Store, gateway: LiteLLMGateway, userId: string, botId?: string, revision?: string,
  incognito = false, skips = noSkips, botOnly = false) {
  const login = gateway.login
  if (!login?.connectorRequest) throw forbidden()
  const account = await login.account(userId, revision, revision ? "task" : undefined)
  const user: Request = (path, init) => login.connectorRequest!(userId, path, init, account.revision)
  if (!botId) return new Knowledge(user, undefined, account.user.teamId ?? undefined, incognito, skips)
  const bot = await botStore(store).getBot(botId)
  if (!bot?.enabled || !await canUseBot(store, bot, userId, account.user.teamId) || !gateway.botKnowledge) throw forbidden()
  const agent = await gateway.botKnowledge.forBot(bot.id)
  return new Knowledge(user, { ...agent, name: bot.name }, undefined, false, skips, botOnly)
}

export class Knowledge {
  constructor(private user: Request, private bot?: { id: string; name: string; request: Request }, private team?: string,
    /** An incognito chat never saves to a shared space unless asked. */
    readonly personalOnly = false,
    /** With team skipped, team entries need an explicit scope. Single skipped entries never reach a session. */
    readonly skips = noSkips,
    /** Other spaces go through the bot owner's sign-in, which work someone else wrote must not use. */
    private readonly botOnly = false) {}

  get defaultScope(): "agent" | "personal" { return this.bot ? "agent" : "personal" }

  /** A bot shares with its users. A person shares with their own team when the gateway lists it, else keeps it personal. */
  async saveDestination(): Promise<{ scope: Scope; scope_id?: string }> {
    if (this.bot || !this.team || this.personalOnly || this.skips.team) return { scope: this.defaultScope }
    const teams = await this.search({ scope: "team", page_size: 1 })
    return "spaces" in teams && teams.spaces.some(s => s.scope_id === this.team)
      ? { scope: "team", scope_id: this.team } : { scope: "personal" }
  }

  private target(scope: Scope, id?: string) {
    if (scope === "agent") {
      if (!this.bot || (id && id !== this.bot.id)) throw forbidden()
      return { request: this.bot.request, scope, scope_id: this.bot.id }
    }
    if (this.bot && (this.botOnly || scope === "personal")) throw forbidden()
    return { request: this.user, scope, scope_id: id }
  }

  async search(filters: Filters): Promise<KnowledgeResult> {
    const { scope, scope_id, query = "", page = 1, page_size = 50 } = filters
    if (scope_id && !scope) throw new AccountError("Choose a scope when specifying scope_id.", 400)
    if ((this.bot || this.skips.team) && !scope) return this.searchSpaces(filters)
    const target = scope ? this.target(scope, scope_id) : { request: this.user, scope_id }
    const params = new URLSearchParams({ query, page: String(page), page_size: String(page_size) })
    if (scope) params.set("scope", scope)
    if (target.scope_id) params.set("scope_id", target.scope_id)
    const data = await send(target.request, memory + "?" + params)
    const required = setup.safeParse(data)
    if (required.success) return required.data
    const result = KnowledgePage.parse(data)
    if (scope === "agent") {
      if (!result.spaces.some(s => s.scope === "agent" && s.scope_id === this.bot!.id)) throw forbidden()
      result.spaces = [{ scope, scope_id: this.bot!.id, name: this.bot!.name }]
    } else {
      // Normally an unscoped query excludes agents. If a gateway mixes them
      // in, ask for each allowed scope before paging so no user notes get lost.
      if (!scope && (result.spaces.some(s => s.scope === "agent") || result.memories.some(m => m.scope === "agent"))) {
        return this.searchSpaces(filters)
      }
      result.spaces = result.spaces.filter(s => s.scope !== "agent" && (!scope || s.scope === scope))
    }
    if (result.memories.some(m => !result.spaces.some(s => s.scope === m.scope && s.scope_id === m.scope_id))) throw forbidden()
    return result
  }

  private async searchSpaces(filters: Filters): Promise<KnowledgeResult> {
    const { page = 1, page_size = 50 } = filters
    const scopes: Scope[] = this.botOnly ? [this.defaultScope] : [this.defaultScope, ...(this.skips.team ? [] : ["team" as const]), "org"]
    const pages: KnowledgePage[] = []
    const results = await Promise.all(scopes.map(part => this.search({ ...filters, scope: part, page: 1 })))
    for (const result of results) {
      if ("setup" in result) return result
      pages.push(result)
    }
    return combinedPage(pages, page, page_size, async (index, number) => {
      const next = await this.search({ ...filters, scope: scopes[index], page: number })
      if ("setup" in next) throw forbidden()
      return next
    })
  }

  isSkipped(entry: KnowledgeEntry) { return this.skips.entries.includes(entry.memory_id) }

  /** The best matches a session may see. Asks for enough rows that skipped entries can't crowd out the rest. */
  async recall(filters: Filters, limit: number): Promise<KnowledgeResult> {
    const result = await this.search({ ...filters, page_size: Math.min(limit + this.skips.entries.length, maxPageSize) })
    if ("setup" in result) return result
    const memories = result.memories.filter(m => !this.isSkipped(m))
    return { ...result, memories: memories.slice(0, limit), total: result.total - (result.memories.length - memories.length) }
  }

  async save(content: string, scope?: Scope, id?: string) {
    if (id && !scope) throw new AccountError("Choose a scope when specifying scope_id.", 400)
    const chosen = scope ? { scope, scope_id: id } : await this.saveDestination()
    const { request, ...destination } = this.target(chosen.scope, chosen.scope_id)
    const row = await send(request, memory, "POST", { content, ...destination })
    return z.object({ memory_id: z.string().uuid() }).parse(row)
  }

  /** Replaces or deletes a fact. Naming another space moves it there under a new memory_id. */
  async change(id: string, content?: string, scope?: Scope, scopeId?: string): Promise<{ ok: true; memory_id?: string }> {
    if (scopeId && !scope) throw new AccountError("Choose a scope when specifying scope_id.", 400)
    const path = memory + "/fact/" + id
    // Look up the authoritative scope before modifying by ID. A bot credential
    // can see other registered agents, and a user can also see personal notes.
    let request = this.user
    let entry
    if (this.bot) {
      try {
        entry = KnowledgeEntry.parse(await send(this.bot.request, path))
        request = this.bot.request
      } catch (error) {
        if (!(error instanceof AccountError && error.statusCode === 403)) throw error
      }
    }
    entry ??= KnowledgeEntry.parse(await send(request, path))
    if (!entry.can_edit || this.target(entry.scope, entry.scope_id).request !== request) throw forbidden()
    if (content !== undefined && scope && (scope !== entry.scope || (scopeId && scopeId !== entry.scope_id))) {
      // The gateway keeps a fact in the space it was saved in, so a move saves
      // a copy in the new space first and then removes the original.
      const copy = await this.save(content, scope, scopeId)
      const moved = { ok: true as const, memory_id: copy.memory_id }
      try {
        await send(request, path, "DELETE")
      } catch (error) {
        // A lost response can hide a delete that went through, so look before
        // undoing: the copy goes only while the original is known to remain.
        // Only a 404 says it is gone: a denied or failed read leaves the outcome unknown.
        const original = await request(path, { method: "GET", signal: AbortSignal.timeout(10000) })
          .then(r => r.ok ? "present" : r.status === 404 ? "gone" : "unknown", () => "unknown")
        if (original === "gone") return moved
        if (original === "present" && await this.change(copy.memory_id).then(() => true, () => false)) throw error
        throw new AccountError("This entry may now be saved in both spaces. Check both and delete the one you don’t want.", 502)
      }
      return moved
    }
    await send(request, path, content === undefined ? "DELETE" : "PUT", content === undefined ? undefined : { content })
    return { ok: true }
  }
}

// Interleave equally ranked matches so a long bot history cannot hide the
// first team or organization match. Each source retains its gateway ordering.
async function combinedPage(pages: KnowledgePage[], page: number, size: number,
  fetchPage: (index: number, page: number) => Promise<KnowledgePage>): Promise<KnowledgePage> {
  const total = pages.reduce((sum, p) => sum + p.total, 0)
  const spaces = pages.flatMap(p => p.spaces)
  const start = (page - 1) * size
  if (start >= total) return { spaces, total, memories: [] }

  // Find the first rank on this page without loading every preceding page.
  const before = (rank: number) => pages.reduce((sum, p) => sum + Math.min(rank, p.total), 0)
  let rank = 0
  let end = start + 1
  while (rank + 1 < end) {
    const mid = Math.floor((rank + end) / 2)
    if (before(mid) <= start) rank = mid
    else end = mid
  }
  const rows: Promise<KnowledgeEntry | undefined>[] = []
  const sources = pages.map(p => new Map([[1, Promise.resolve(p)]]))
  let offset = before(rank)
  for (; offset < Math.min(total, start + size); rank++) {
    for (const [i, source] of pages.entries()) {
      if (rank >= source.total || offset++ < start) continue
      const number = Math.floor(rank / size) + 1
      const current = sources[i].get(number) ?? fetchPage(i, number)
      sources[i].set(number, current)
      const index = rank % size
      rows.push(current.then(p => p.memories[index]))
      if (rows.length === size) break
    }
  }
  return { spaces, total, memories: (await Promise.all(rows)).filter((m): m is KnowledgeEntry => !!m) }
}

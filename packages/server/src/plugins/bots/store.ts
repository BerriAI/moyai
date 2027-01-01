import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import { desc, eq, sql } from "drizzle-orm"
import type { Bot } from "@moyai/shared"
import { botsTable } from "../../db/schema.js"
import { defineStoreSlice, type MemoryOwner, type MemorySlice } from "../../db/slice.js"
import type { Store } from "../../db/store.js"

export interface BotStore {
  upsertBot(bot: Bot): Promise<Bot>
  listBots(): Promise<Bot[]>
  getBot(id: string): Promise<Bot | null>
  botInUse(id: string): Promise<boolean>
  deleteBot(id: string): Promise<boolean>
}

function toIso(d: Date | string | null | undefined): string {
  if (!d) return new Date().toISOString()
  return d instanceof Date ? d.toISOString() : d
}

class PostgresBots implements BotStore {
  constructor(private readonly db: NodePgDatabase<Record<string, unknown>>) {}

  async upsertBot(b: Bot): Promise<Bot> {
    await this.db
      .insert(botsTable)
      .values({ ...b, createdAt: new Date(b.createdAt), updatedAt: new Date(b.updatedAt) })
      .onConflictDoUpdate({
        target: botsTable.id,
        set: {
          name: b.name,
          description: b.description,
          avatarIcon: b.avatarIcon,
          avatarColor: b.avatarColor,
          visibility: b.visibility ?? "private",
          chatGuests: b.chatGuests ?? [],
          sharedTeamIds: b.sharedTeamIds ?? [],
          sharedOrganizationId: b.sharedOrganizationId ?? null,
          workspaceEdit: b.workspaceEdit ?? null,
          incognito: b.incognito ?? false,
          mcpAccess: b.mcpAccess ?? "all",
          harnessId: b.harnessId,
          blueprintId: b.blueprintId,
          modelId: b.modelId,
          systemPrompt: b.systemPrompt,
          maxChildSessions: b.maxChildSessions,
          githubIdentity: b.githubIdentity ?? "owner",
          schedulePaused: b.schedulePaused ?? false,
          enabled: b.enabled,
          updatedAt: new Date(b.updatedAt),
        },
      })
    return b
  }

  async listBots(): Promise<Bot[]> {
    const rows = await this.db.select().from(botsTable).orderBy(desc(botsTable.updatedAt))
    return rows.map((r) => ({ ...r, createdAt: toIso(r.createdAt), updatedAt: toIso(r.updatedAt) }))
  }

  async getBot(id: string): Promise<Bot | null> {
    const [r] = await this.db.select().from(botsTable).where(eq(botsTable.id, id))
    return r ? { ...r, createdAt: toIso(r.createdAt), updatedAt: toIso(r.updatedAt) } : null
  }

  async botInUse(id: string): Promise<boolean> {
    const result = await this.db.execute(sql`SELECT
      EXISTS (SELECT 1 FROM sessions WHERE bot_id = ${id} AND (is_bot_chat OR task_key IS NOT NULL))
      OR EXISTS (SELECT 1 FROM automations WHERE bot_id = ${id}) AS used`)
    return result.rows[0].used === true
  }

  async deleteBot(id: string): Promise<boolean> {
    const res = await this.db.delete(botsTable).where(eq(botsTable.id, id)).returning()
    return res.length > 0
  }
}

class MemoryBots implements BotStore, MemorySlice {
  private bots = new Map<string, Bot>()

  constructor(private readonly store: MemoryOwner) {}

  // This field name is the one the local store file already uses.
  snapshot() {
    return { bots: this.bots }
  }

  restore(snapshot: Record<string, unknown>) {
    Object.assign(this, snapshot)
  }

  async upsertBot(b: Bot): Promise<Bot> {
    const saved: Bot = { ...b, visibility: b.visibility ?? "private", mcpAccess: b.mcpAccess ?? "all" }
    this.bots.set(b.id, saved)
    return { ...saved }
  }
  async listBots(): Promise<Bot[]> {
    return [...this.bots.values()]
  }
  async getBot(id: string): Promise<Bot | null> {
    return this.bots.get(id) ?? null
  }
  // Postgres answers this with one query over sessions and automations. Here the owning store holds both, and
  // both are read without waiting, so nothing can change between the two looks.
  async botInUse(id: string): Promise<boolean> {
    for (const s of this.store.sessionsNow()) if (s.botId === id && (s.isBotChat || s.taskKey != null)) return true
    for (const a of this.store.automationsNow()) if (a.botId === id) return true
    return false
  }
  async deleteBot(id: string): Promise<boolean> {
    return this.bots.delete(id)
  }
}

export const botsSlice = defineStoreSlice<BotStore>({
  id: "bots",
  operations: { upsertBot: "write", listBots: "read", getBot: "read", botInUse: "read", deleteBot: "write" },
  postgres: db => new PostgresBots(db),
  memory: store => new MemoryBots(store),
})

/** The bots of this store. Inside a store transaction, pass the transaction's store. */
export function botStore(store: Pick<Store, "slice">): BotStore {
  return store.slice(botsSlice)
}

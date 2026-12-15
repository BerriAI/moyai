import type { Store } from "../db/store.js"

const PERSONAS_KEY = "slack:personas"

export interface SlackPersona {
  name: string
  sessionId: string
  userId: string
  channels: string[]
  threads: string[]
  dms: boolean
  claimedAt: string
}

export interface PersonaRouteDecision {
  targets: Array<{
    persona: SlackPersona
    reason: "named" | "thread_owner" | "sole_listener" | "multi_bot_hint"
    otherPersonas: string[]
  }>
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function normalizeChannel(ch: string): string {
  return ch.trim().replace(/^#/, "").toLowerCase()
}

export function parseSlackThreadTarget(raw: string): string | null {
  const trimmed = raw.trim()
  const direct = trimmed.match(/^([CGD][A-Z0-9]{8,}):(\d+\.\d+)$/i)
  if (direct) return `${direct[1].toUpperCase()}:${direct[2]}`
  try {
    const url = new URL(trimmed)
    const match = url.pathname.match(/\/archives\/([CGD][A-Z0-9]{8,})\/p(\d{10})(\d{6})/i)
    if (!match) return null
    const channel = match[1].toUpperCase()
    const threadParam = url.searchParams.get("thread_ts")
    const ts = threadParam && /^\d+\.\d+$/.test(threadParam) ? threadParam : `${match[2]}.${match[3]}`
    return `${channel}:${ts}`
  } catch {
    return null
  }
}

export class SlackPersonaStore {
  constructor(private readonly store: Store) {}

  async list(): Promise<SlackPersona[]> {
    const raw = await this.store.getSetting(PERSONAS_KEY)
    if (!raw) return []
    try {
      const parsed = JSON.parse(raw) as SlackPersona[]
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  async getBySession(sessionId: string): Promise<SlackPersona | null> {
    const personas = await this.list()
    return personas.find((p) => p.sessionId === sessionId) ?? null
  }

  private async save(personas: SlackPersona[]): Promise<void> {
    await this.store.setSetting(PERSONAS_KEY, JSON.stringify(personas))
  }

  async upsert(input: {
    name: string
    sessionId: string
    userId: string
    channels?: string[]
    threads?: string[]
    dms?: boolean
  }): Promise<SlackPersona> {
    const name = input.name.trim()
    if (!name || name.length > 40) throw new Error("Persona name must be 1 to 40 characters.")
    const personas = await this.list()
    const conflict = personas.find(
      (p) => p.name.toLowerCase() === name.toLowerCase() && p.sessionId !== input.sessionId,
    )
    if (conflict) {
      throw new Error(`Persona '${name}' is already claimed by session ${conflict.sessionId}.`)
    }
    const existing = personas.find((p) => p.sessionId === input.sessionId)
    const normalizedThreads = (input.threads ?? [])
      .map((t) => parseSlackThreadTarget(t) ?? t.trim())
      .filter(Boolean)
    const next: SlackPersona = {
      name,
      sessionId: input.sessionId,
      userId: input.userId,
      channels: [...new Set([...(existing?.channels ?? []), ...(input.channels ?? []).map(normalizeChannel)].filter(Boolean))],
      threads: [...new Set([...(existing?.threads ?? []), ...normalizedThreads])],
      dms: input.dms ?? existing?.dms ?? false,
      claimedAt: existing?.claimedAt ?? new Date().toISOString(),
    }
    const updated = personas.filter((p) => p.sessionId !== input.sessionId)
    updated.push(next)
    await this.save(updated)
    return next
  }

  async unlisten(
    sessionId: string,
    input: { channels?: string[]; threads?: string[]; dms?: boolean },
    userId?: string,
  ): Promise<SlackPersona | null> {
    const personas = await this.list()
    const target = personas.find((p) => p.sessionId === sessionId)
    if (!target) return null
    if (userId && target.userId !== userId) return null
    const dropChannels = new Set((input.channels ?? []).map(normalizeChannel))
    const dropThreads = new Set((input.threads ?? []).map((t) => parseSlackThreadTarget(t) ?? t.trim()))
    if (dropChannels.size > 0) {
      target.channels = target.channels.filter((c) => !dropChannels.has(normalizeChannel(c)))
    }
    if (dropThreads.size > 0) {
      target.threads = target.threads.filter((t) => !dropThreads.has(t))
    }
    if (input.dms) {
      target.dms = false
    }
    await this.save(personas)
    return target
  }

  async isFileAccessible(channels: string[], isDm = false): Promise<boolean> {
    const personas = await this.list()
    if (personas.length === 0) return false
    const keys = new Set(channels.map(normalizeChannel))
    return personas.some((p) => {
      if (isDm && p.dms) return true
      if (p.channels.some((c) => keys.has(normalizeChannel(c)))) return true
      return p.threads.some((t) => keys.has(normalizeChannel(t.split(":")[0] ?? "")))
    })
  }

  async recordThreadOwnership(sessionId: string, threadKey: string): Promise<void> {
    const personas = await this.list()
    const target = personas.find((p) => p.sessionId === sessionId)
    if (!target || target.threads.includes(threadKey)) return
    target.threads.push(threadKey)
    await this.save(personas)
  }

  async remove(sessionId: string, userId?: string): Promise<boolean> {
    const personas = await this.list()
    const found = personas.find((p) => p.sessionId === sessionId)
    if (!found) return false
    if (userId && found.userId !== userId) return false
    await this.save(personas.filter((p) => p.sessionId !== sessionId))
    return true
  }

  /**
   * Factory-compatible multi-persona routing rules:
   * 1. Explicit name mention in message text -> route to named persona(s).
   * 2. Thread reply where a persona owns/watches the thread -> route to that persona.
   * 3. Single persona listening in channel/DM -> route to that persona.
   * 4. Multiple personas, nobody named -> route to longest-listening persona with multi_bot_hint.
   */
  async route(input: {
    channel: string
    channelName?: string
    threadTs?: string
    isDm?: boolean
    text: string
  }): Promise<PersonaRouteDecision> {
    const personas = await this.list()
    const channelKeys = new Set(
      [input.channel, input.channelName].filter((v): v is string => Boolean(v)).map(normalizeChannel),
    )
    const threadKey = input.threadTs ? `${input.channel}:${input.threadTs}` : undefined

    const listeners = personas.filter((p) => {
      if (input.isDm && p.dms) return true
      if (threadKey && p.threads.includes(threadKey)) return true
      return p.channels.some((c) => channelKeys.has(normalizeChannel(c)))
    })

    if (listeners.length === 0) return { targets: [] }

    // 1. Named persona(s)
    const named = listeners.filter((p) => new RegExp(`\\b${escapeRegExp(p.name)}\\b`, "i").test(input.text))
    if (named.length > 0) {
      return {
        targets: named.map((persona) => ({
          persona,
          reason: "named",
          otherPersonas: listeners.filter((o) => o.sessionId !== persona.sessionId).map((o) => o.name),
        })),
      }
    }

    // 2. Thread ownership
    if (threadKey) {
      const owners = listeners.filter((p) => p.threads.includes(threadKey))
      if (owners.length > 0) {
        return {
          targets: owners.map((persona) => ({
            persona,
            reason: "thread_owner",
            otherPersonas: listeners.filter((o) => o.sessionId !== persona.sessionId).map((o) => o.name),
          })),
        }
      }
    }

    // 3. Sole listener
    if (listeners.length === 1) {
      return {
        targets: [{ persona: listeners[0], reason: "sole_listener", otherPersonas: [] }],
      }
    }

    // 4. Multiple listeners, nobody named -> longest-listening persona gets hint responsibility
    const ordered = [...listeners].sort((a, b) => a.claimedAt.localeCompare(b.claimedAt))
    const primary = ordered[0]
    return {
      targets: [
        {
          persona: primary,
          reason: "multi_bot_hint",
          otherPersonas: ordered.slice(1).map((o) => o.name),
        },
      ],
    }
  }
}

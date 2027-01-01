import type { Session, SessionEvent, SessionFolder } from "@moyai/shared"

/**
 * A copy of the last few transcripts and of the session list, kept in this browser profile's IndexedDB.
 * A phone discards the tab all the time, and without a copy every reload downloads the whole session again.
 *
 * The copy is never the source of truth: a transcript is shown only after the server has answered for the
 * session, and the list only until the server's list arrives. It belongs to one signed-in account at a time,
 * holds nothing from an incognito or shared session, is bounded in size and age, and leaves the device only
 * by being deleted. Every failure (no IndexedDB, a full disk, a blocked database) reads as "nothing stored".
 */

const DATABASE = "moyai-device-sessions"
/**
 * Which transcripts are stored, kept where it can be read at once. Opening the database takes a while on a
 * cold start, and a session with no copy must not wait for that before its download starts.
 */
const HINT = "moyai-device-sessions"
const STATE = "state"
const TRANSCRIPTS = "transcripts"
const EVENTS = "events"
const STORES = [STATE, TRANSCRIPTS, EVENTS]

export const DEVICE_SESSION_LIMITS = {
  /** Transcripts kept; the one used longest ago goes first. */
  transcripts: 5,
  /** Characters of JSON one transcript may take. A longer one is not kept. */
  transcriptChars: 8_000_000,
  /** Characters of JSON all transcripts may take together. */
  totalChars: 20_000_000,
  /** Characters of JSON the session list may take. A longer one is not kept. */
  listChars: 4_000_000,
  /** A sign-in lasts seven days, so nothing older is worth showing. */
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
  /** A long transcript is stored in records of this many events, so a save writes only the new ones. */
  chunk: 250,
} as const

/** Streaming appends a few events at a time; one write a second covers them. */
const TRANSCRIPT_WRITE_DELAY_MS = 1_000
/** Server lists arrive in bursts while anything is running, and one check of the database covers a burst. */
const RECONCILE_DELAY_MS = 2_000
/** A write waits for a quiet moment on the page, but not longer than this. */
const IDLE_TIMEOUT_MS = 2_000
/**
 * The list refreshes on every change anywhere and is rewritten whole. The first write follows the first list;
 * after that a write as the page is hidden is the one that matters, so the timed ones are far apart.
 */
const LIST_WRITE_DELAY_MS = 5_000
const LIST_WRITE_INTERVAL_MS = 30_000
/**
 * A store that never answers (some browsers stall IndexedDB after a restore) must not hold a session back.
 * Past this wait the session loads from the server as if nothing were stored.
 */
const READ_DEADLINE_MS = 3_000
/** A store still not open after this long is treated as unavailable for the rest of the page. */
const GIVE_UP_MS = 5_000
/** Signing out waits for the store to be emptied, but not for a store that never answers. */
const CLEAR_DEADLINE_MS = 2_000

function within<T>(work: Promise<T>, ms: number, late: T, onLate?: () => void): Promise<T> {
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      onLate?.()
      resolve(late)
    }, ms)
    void work.then(value => {
      clearTimeout(timer)
      resolve(value)
    })
  })
}

interface TranscriptRecord {
  id: string
  savedAt: number
  chars: number
  /** The stored events run from `first` to `cursor`. A later save continues them only if it overlaps that range. */
  first: number
  cursor: number
}

interface ListRecord {
  savedAt: number
  json: string
}

export interface DeviceSessionList {
  sessions: Session[]
  folders: SessionFolder[]
  /** The sessions that came from Slack, which decides how their rows are titled. */
  slack: string[]
}

/**
 * Whether a session may be copied to the device. An incognito chat promises to leave no trace, and a session
 * someone else shared can be withdrawn at any time, so neither is ever written.
 */
export function keptOnDevice(session: Pick<Session, "incognito" | "unpersonalized" | "sharedBy">): boolean {
  return !session.incognito && !session.unpersonalized && !session.sharedBy
}

/** One key per signed-in identity and team, so another account or team never reads this one's copy. */
export function deviceOwner(account?: { id: string; mode: string; teamId: string | null; directoryId?: string | null }): string | undefined {
  return account?.id ? JSON.stringify([account.mode, account.id, account.teamId ?? null, account.directoryId ?? null]) : undefined
}

type Hints = Pick<Storage, "getItem" | "setItem" | "removeItem">

function defaultHints(): Hints | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage
  } catch {
    return undefined
  }
}

/**
 * Runs after the delay and then in the page's next quiet moment, so a write does not land on a tap or on a
 * frame being drawn. Returns how to call it off.
 */
function later(run: () => void, delay: number): () => void {
  let idle: number | undefined
  const timer = setTimeout(() => {
    if (typeof requestIdleCallback === "function") idle = requestIdleCallback(run, { timeout: IDLE_TIMEOUT_MS })
    else run()
  }, delay)
  return () => {
    clearTimeout(timer)
    if (idle !== undefined) cancelIdleCallback(idle)
  }
}

function defaultFactory(): IDBFactory | undefined {
  try {
    return typeof indexedDB === "undefined" ? undefined : indexedDB
  } catch {
    return undefined
  }
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = factory.open(DATABASE, 1)
    open.onupgradeneeded = () => {
      const db = open.result
      db.createObjectStore(STATE)
      db.createObjectStore(TRANSCRIPTS, { keyPath: "id" })
      db.createObjectStore(EVENTS)
    }
    open.onsuccess = () => {
      const db = open.result
      db.onversionchange = () => db.close()
      resolve(db)
    }
    open.onerror = () => reject(open.error)
    open.onblocked = () => reject(new Error("The device store is blocked."))
  })
}

async function transact<T>(db: IDBDatabase, mode: IDBTransactionMode, run: (tx: IDBTransaction) => Promise<T>): Promise<T> {
  const tx = db.transaction(STORES, mode)
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("The device store transaction was aborted."))
  })
  // A failure inside `run` is reported from there; the abort it causes must not also surface as unhandled.
  done.catch(() => {})
  try {
    const result = await run(tx)
    await done
    return result
  } catch (error) {
    try { tx.abort() } catch { /* Already finished. */ }
    throw error
  }
}

const eventsOf = (id: string) => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER])

function dropTranscript(tx: IDBTransaction, id: string) {
  tx.objectStore(TRANSCRIPTS).delete(id)
  tx.objectStore(EVENTS).delete(eventsOf(id))
}

/**
 * Removes everything stored, whoever it belonged to. Called when the person signs out and when the server
 * says the sign-in has ended. Tabs still open on the old account fail the owner check and stop writing.
 */
export function clearDeviceSessions(
  factory: IDBFactory | undefined = defaultFactory(), deadlineMs = CLEAR_DEADLINE_MS, hints: Hints | undefined = defaultHints(),
): Promise<void> {
  const forgetHint = () => {
    try { hints?.removeItem(HINT) } catch { /* Storage is refused, so no hint was written either. */ }
  }
  forgetHint()
  if (!factory) return Promise.resolve()
  const clear = async () => {
    try {
      const db = await openDatabase(factory)
      try {
        await transact(db, "readwrite", async tx => {
          for (const store of STORES) tx.objectStore(store).clear()
        })
      } finally {
        db.close()
      }
    } catch {
      // Nothing could be stored in a profile whose store cannot be opened.
    }
    // A tab that was mid-write when this started may have put its hint back.
    forgetHint()
  }
  return within(clear(), deadlineMs, undefined)
}

export class DeviceSessions {
  private owner: string | undefined
  private readonly now: () => number
  private readonly hints: Hints | undefined
  /** What the hint named when the page started, used until the database has opened and says for itself. */
  private readonly hinted: ReadonlySet<string>
  private readonly readDeadlineMs: number
  private readonly db: Promise<IDBDatabase | null>
  private opened = false
  /** The stored set changed since the hint was last written. */
  private hintStale = false
  /** Transcripts this tab knows are stored. Another tab may have evicted one; a read then finds nothing. */
  private readonly stored = new Set<string>()
  /** Sessions not written again from this page: deleted, not allowed, too large, or a write failed. */
  private readonly skipped = new Set<string>()
  /** Sessions the server's list did not name. They are not written until a later list names them. */
  private readonly unlisted = new Set<string>()
  private readonly pending = new Map<string, readonly SessionEvent[]>()
  private pendingList: { sessions: Session[]; folders: SessionFolder[]; slack: () => Iterable<string> } | undefined
  /** What the latest server list allows, until it has been applied to the database. */
  private listed: { ids: ReadonlySet<string>; keepsList: boolean } | undefined
  /** The sessions the latest server list allows, and whether this page keeps a list at all. */
  private latest: ReadonlySet<string> = new Set()
  private keepsList = true
  private reconciled = false
  private cancelReconcile: (() => void) | undefined
  private cancelTranscriptWrite: (() => void) | undefined
  private cancelListWrite: (() => void) | undefined
  private listWrittenAt = -Infinity
  private listTooLarge = false
  /** Operations run one after another, so a removal always lands after the write it follows. */
  private queue: Promise<unknown> = Promise.resolve()

  /** Without an owner (nobody signed in) or without IndexedDB, every read is empty and every write is dropped. */
  constructor(owner: string | undefined, options: {
    indexedDB?: IDBFactory; hints?: Hints; now?: () => number; readDeadlineMs?: number; giveUpMs?: number
  } = {}) {
    const factory = options.indexedDB ?? defaultFactory()
    this.owner = factory ? owner : undefined
    this.now = options.now ?? Date.now
    this.hints = options.hints ?? defaultHints()
    this.hinted = this.readHint()
    this.readDeadlineMs = options.readDeadlineMs ?? READ_DEADLINE_MS
    this.db = this.owner && factory ? this.claim(factory, this.owner).catch(() => null) : Promise.resolve(null)
    // A store that never opens would otherwise make every session wait out the open deadline and queue every write.
    const giveUp = setTimeout(() => this.retire(true), options.giveUpMs ?? GIVE_UP_MS)
    void this.db.then(db => {
      clearTimeout(giveUp)
      this.opened = true
      if (!db) this.retire(true)
      else if (this.owner) this.writeHint()
    })
  }

  /**
   * Stops this page from reading or writing: the store is unusable, or it is no longer this sign-in's (the
   * account signed out in another tab, or someone else signed in). A hint that still names this owner goes
   * too when nothing stands behind it, or every later start would wait for a copy that never comes. One that
   * names a new owner is theirs and is left alone.
   */
  private retire(forgetHint: boolean) {
    if (forgetHint && this.owner) {
      try {
        const hint = JSON.parse(this.hints?.getItem(HINT) ?? "null") as { owner?: unknown } | null
        if (hint?.owner === this.owner) this.hints?.removeItem(HINT)
      } catch {
        // Storage is refused, so there is no hint to remove.
      }
    }
    this.owner = undefined
    this.queue = Promise.resolve()
    this.stored.clear()
    this.pending.clear()
    this.pendingList = undefined
    this.listed = undefined
    this.cancelReconcile?.()
    this.cancelTranscriptWrite?.()
    this.cancelListWrite?.()
    this.cancelReconcile = this.cancelTranscriptWrite = this.cancelListWrite = undefined
  }

  private readHint(): ReadonlySet<string> {
    try {
      const hint = JSON.parse(this.hints?.getItem(HINT) ?? "null") as { owner?: unknown; ids?: unknown } | null
      return new Set(this.owner && hint?.owner === this.owner && Array.isArray(hint.ids) ? hint.ids as string[] : [])
    } catch {
      return new Set()
    }
  }

  /** Only called right after a transaction confirmed this owner, so it never names another sign-in's sessions. */
  private writeHint() {
    this.hintStale = false
    try {
      this.hints?.setItem(HINT, JSON.stringify({ owner: this.owner, ids: [...this.stored] }))
    } catch {
      // Without the hint every session downloads as before.
    }
  }

  private remember(id: string) {
    if (!this.stored.has(id)) this.hintStale = true
    this.stored.add(id)
  }

  private unremember(id: string) {
    if (this.stored.delete(id)) this.hintStale = true
  }

  /** Opens the store for this owner. Whatever another account left behind is removed first. */
  private async claim(factory: IDBFactory, owner: string): Promise<IDBDatabase> {
    const db = await openDatabase(factory)
    await transact(db, "readwrite", async tx => {
      const state = tx.objectStore(STATE)
      if (await request(state.get("owner")) !== owner) {
        for (const store of STORES) tx.objectStore(store).clear()
        state.put(owner, "owner")
        return
      }
      for (const record of await request(tx.objectStore(TRANSCRIPTS).getAll()) as TranscriptRecord[]) {
        if (this.expired(record.savedAt)) dropTranscript(tx, record.id)
        else this.stored.add(record.id)
      }
      const list = await request(state.get("sessions")) as ListRecord | undefined
      if (list && this.expired(list.savedAt)) {
        state.delete("sessions")
        state.delete("sessionIds")
      }
    })
    return db
  }

  private expired(savedAt: number) {
    const age = this.now() - savedAt
    return age > DEVICE_SESSION_LIMITS.maxAgeMs || age < 0
  }

  /**
   * Runs one transaction for this owner, after the ones already queued. Resolves to undefined when the store
   * is unavailable, now belongs to another account, or the transaction failed.
   */
  private run<T>(mode: IDBTransactionMode, work: (tx: IDBTransaction) => Promise<T>): Promise<T | undefined> {
    if (!this.owner) return Promise.resolve(undefined)
    const next = this.queue.then(async () => {
      const db = await this.db
      if (!db || !this.owner) return undefined
      let owner: unknown = null
      try {
        return await transact(db, mode, async tx => {
          owner = await request(tx.objectStore(STATE).get("owner"))
          return owner === this.owner ? work(tx) : undefined
        })
      } catch {
        return undefined
      } finally {
        // No owner at all means the store was emptied (a sign-out), so nothing stands behind this page's hint.
        if (owner !== this.owner) this.retire(owner === undefined)
        else if (this.hintStale) this.writeHint()
      }
    })
    this.queue = next
    return next
  }

  /**
   * Answers at once, so a session with no copy starts its download without waiting for the database. A stale
   * yes costs one read that finds nothing, and a stale no one download.
   */
  hasTranscript(id: string): boolean {
    if (!this.owner) return false
    return this.opened ? this.stored.has(id) : this.hinted.has(id)
  }

  async readTranscript(id: string): Promise<SessionEvent[] | undefined> {
    const events = await within(this.run("readonly", async tx => {
      const record = await request(tx.objectStore(TRANSCRIPTS).get(id)) as TranscriptRecord | undefined
      if (!record || this.expired(record.savedAt)) return undefined
      const chunks = await request(tx.objectStore(EVENTS).getAll(eventsOf(id))) as string[]
      const events: SessionEvent[] = []
      let last = 0
      // Chunks come back in sequence order. Anything out of order is dropped, never reordered.
      for (const chunk of chunks) {
        for (const event of JSON.parse(chunk) as SessionEvent[]) {
          if (event.seq <= last) continue
          events.push(event)
          last = event.seq
        }
      }
      return events
    }), this.readDeadlineMs, undefined, () => this.retire(true))
    if (events?.length) return events
    this.unremember(id)
    return undefined
  }

  /** Keeps the newest events given for this session. The write happens shortly after, and once for a burst. */
  saveTranscript(id: string, events: readonly SessionEvent[]) {
    if (!this.owner || this.skipped.has(id) || this.unlisted.has(id) || !events.length) return
    this.pending.set(id, events)
    this.cancelTranscriptWrite ??= later(() => {
      this.cancelTranscriptWrite = undefined
      this.writeTranscripts()
    }, TRANSCRIPT_WRITE_DELAY_MS)
  }

  private writeTranscripts() {
    const writes = [...this.pending]
    this.pending.clear()
    for (const [id, events] of writes) void this.writeTranscript(id, events)
  }

  private async writeTranscript(id: string, events: readonly SessionEvent[]) {
    const evicted = await this.run("readwrite", async tx => {
      if (this.skipped.has(id)) return undefined
      if (this.unlisted.has(id)) return []
      const records = tx.objectStore(TRANSCRIPTS)
      const chunks = tx.objectStore(EVENTS)
      let record = await request(records.get(id)) as TranscriptRecord | undefined
      const first = events[0].seq
      const last = events[events.length - 1].seq
      let fresh = events
      if (record && first >= record.first && first <= record.cursor) {
        // These events continue the stored ones, so only the part after them is written.
        let start = events.length
        while (start > 0 && events[start - 1].seq > record.cursor) start -= 1
        fresh = events.slice(start)
      } else if (!record || last >= record.cursor) {
        if (record) chunks.delete(eventsOf(id))
        record = undefined
      } else {
        // Another tab already stored a newer copy that these events do not connect to.
        return []
      }
      let chars = record?.chars ?? 0
      const writes: [number, string][] = []
      for (let index = 0; index < fresh.length; index += DEVICE_SESSION_LIMITS.chunk) {
        const json = JSON.stringify(fresh.slice(index, index + DEVICE_SESSION_LIMITS.chunk))
        chars += json.length
        if (chars > DEVICE_SESSION_LIMITS.transcriptChars) {
          dropTranscript(tx, id)
          return undefined
        }
        writes.push([fresh[index].seq, json])
      }
      for (const [seq, json] of writes) chunks.put(json, [id, seq])
      records.put({
        id, savedAt: this.now(), chars, first: record?.first ?? first, cursor: Math.max(last, record?.cursor ?? 0),
      } satisfies TranscriptRecord)
      // This one is in use, so it is the last to go; the rest go oldest first.
      const all = (await request(records.getAll()) as TranscriptRecord[])
        .sort((a, b) => Number(b.id === id) - Number(a.id === id) || b.savedAt - a.savedAt)
      const evicted: string[] = []
      let total = 0
      all.forEach((item, index) => {
        total += item.chars
        if (index < DEVICE_SESSION_LIMITS.transcripts && total <= DEVICE_SESSION_LIMITS.totalChars) return
        dropTranscript(tx, item.id)
        evicted.push(item.id)
      })
      return evicted
    })
    if (!evicted) {
      // Too large, or the write failed (a full disk, a closed database). Do not try again from this page.
      this.skipped.add(id)
      this.unremember(id)
      return
    }
    if (!this.unlisted.has(id)) this.remember(id)
    for (const other of evicted) this.unremember(other)
    if (this.hintStale && this.owner) this.writeHint()
  }

  /**
   * Brings what is stored in line with the server's session list. A transcript whose session is gone from the
   * list (deleted here or elsewhere) or may no longer be kept (it became incognito) is removed, whichever tab
   * or earlier visit stored it, and so is a stored list that still names such a session. `keepsList` is false
   * where nothing reads the stored list, so none is left behind to go stale.
   */
  keepOnly(sessions: readonly Session[], keepsList = false) {
    if (!this.owner) return
    const listed = new Set<string>()
    for (const session of sessions) {
      if (keptOnDevice(session)) listed.add(session.id)
      // An older answer for this session may still be on its way, and must not store it again.
      else this.skipped.add(session.id)
    }
    for (const id of this.unlisted) if (listed.has(id)) this.unlisted.delete(id)
    for (const id of [...this.pending.keys()]) {
      if (listed.has(id)) continue
      this.pending.delete(id)
      // A session created a moment ago can be missing from a list requested before it. A later list restores it.
      this.unlisted.add(id)
    }
    this.latest = listed
    this.keepsList = keepsList
    if (!keepsList) {
      // A list saved a moment ago at phone width must not be written after this one removed it.
      this.pendingList = undefined
      this.cancelListWrite?.()
      this.cancelListWrite = undefined
    }
    this.listed = { ids: listed, keepsList }
    // Lists arrive in bursts. The first is applied at once and the rest shortly after the last of a burst.
    this.cancelReconcile ??= later(() => {
      this.cancelReconcile = undefined
      this.reconcile()
    }, this.reconciled ? RECONCILE_DELAY_MS : 0)
    this.reconciled = true
  }

  private reconcile() {
    const listed = this.listed
    this.listed = undefined
    if (!listed) return
    void this.run("readwrite", async tx => {
      const state = tx.objectStore(STATE)
      // The database is asked, not this tab's memory: another tab or an earlier visit may have stored these.
      const gone = (await request(tx.objectStore(TRANSCRIPTS).getAllKeys()) as string[]).filter(id => !listed.ids.has(id))
      for (const id of gone) dropTranscript(tx, id)
      const rows = await request(state.get("sessionIds")) as string[] | undefined
      if (!listed.keepsList || rows?.some(id => !listed.ids.has(id))) {
        state.delete("sessions")
        state.delete("sessionIds")
      }
      return gone
    }).then(gone => {
      for (const id of gone ?? []) {
        this.unremember(id)
        // A newer list may have arrived while this one was applied, and the newest decides what may be saved.
        if (!this.skipped.has(id) && !this.latest.has(id)) this.unlisted.add(id)
      }
      if (this.hintStale && this.owner) this.writeHint()
    })
  }

  /** Deletes the stored transcript. A later save may store the session again. */
  removeTranscript(id: string): Promise<void> {
    this.pending.delete(id)
    this.unremember(id)
    return this.run("readwrite", async tx => dropTranscript(tx, id)).then(() => {})
  }

  /** Deletes the stored transcript and never stores this session again from this page. */
  forgetTranscript(id: string): Promise<void> {
    this.skipped.add(id)
    return this.removeTranscript(id)
  }

  readList(): Promise<DeviceSessionList | undefined> {
    return within(this.run("readonly", async tx => {
      const record = await request(tx.objectStore(STATE).get("sessions")) as ListRecord | undefined
      if (!record || this.expired(record.savedAt)) return undefined
      const list = JSON.parse(record.json) as DeviceSessionList
      return Array.isArray(list.sessions) && Array.isArray(list.folders) && Array.isArray(list.slack) ? list : undefined
    }), this.readDeadlineMs, undefined, () => this.retire(true))
  }

  /** Keeps the session list for the next start. The write happens shortly after, and once for a burst. */
  saveList(sessions: readonly Session[], folders: readonly SessionFolder[], slack: () => Iterable<string> = () => []) {
    if (!this.owner || this.listTooLarge || !this.keepsList) return
    // Which sessions came from Slack is asked when the list is written: the page learns it after the list itself.
    this.pendingList = { sessions: sessions.filter(keptOnDevice), folders: [...folders], slack }
    this.cancelListWrite ??= later(() => {
      this.cancelListWrite = undefined
      this.writeList()
    }, Math.max(LIST_WRITE_DELAY_MS, this.listWrittenAt + LIST_WRITE_INTERVAL_MS - Date.now()))
  }

  private writeList() {
    const pending = this.pendingList
    this.pendingList = undefined
    if (!pending) return
    this.listWrittenAt = Date.now()
    void this.run("readwrite", async tx => {
      const ids = new Set(pending.sessions.map(session => session.id))
      const list: DeviceSessionList = {
        sessions: pending.sessions, folders: pending.folders, slack: [...pending.slack()].filter(id => ids.has(id)),
      }
      const json = JSON.stringify(list)
      const state = tx.objectStore(STATE)
      if (json.length > DEVICE_SESSION_LIMITS.listChars) {
        // A list this long is not worth serializing again on every refresh.
        this.listTooLarge = true
        state.delete("sessions")
        state.delete("sessionIds")
      } else {
        state.put({ savedAt: this.now(), json } satisfies ListRecord, "sessions")
        // Kept beside the list so a later server list can be checked against it without reading the list.
        state.put([...ids], "sessionIds")
      }
    })
  }

  /** Writes everything pending now. The page calls this as it is hidden, since a discarded tab gets no later chance. */
  flush(): Promise<void> {
    this.cancelReconcile?.()
    this.cancelTranscriptWrite?.()
    this.cancelListWrite?.()
    this.cancelReconcile = this.cancelTranscriptWrite = this.cancelListWrite = undefined
    this.reconcile()
    this.writeTranscripts()
    this.writeList()
    return this.queue.then(() => {})
  }
}

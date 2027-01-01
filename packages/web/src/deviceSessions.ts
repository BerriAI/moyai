import type { Session, SessionEvent } from "@moyai/shared"

/**
 * A copy of the last few transcripts, kept in this browser profile's IndexedDB. A phone discards the tab all
 * the time, and without a copy every reload downloads the whole session again.
 *
 * The copy is never the source of truth: a transcript is shown only after the server has answered for the
 * session. It belongs to one signed-in account at a time, holds nothing from an incognito or shared session,
 * is bounded in size and age, and leaves the device only by being deleted. Every failure (no IndexedDB, a full
 * disk, a blocked database) reads as "nothing stored".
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
  /** A sign-in lasts seven days, so nothing older is worth showing. */
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
  /** A long transcript is stored in records of this many events, so a save writes only the new ones. */
  chunk: 250,
} as const

/**
 * Streaming appends a few events at a time, and one write covers a burst. The wait also keeps the first write
 * of a long transcript out of the moments in which its session is still being drawn.
 */
const TRANSCRIPT_WRITE_DELAY_MS = 2_000
/** Server lists arrive in bursts while anything is running, and one check of the database covers a burst. */
const RECONCILE_DELAY_MS = 2_000
/** A write waits for a quiet moment on the page, but not longer than this. */
const IDLE_TIMEOUT_MS = 2_000
/**
 * A store that is slow to answer must not hold a session back. Past this wait the session loads from the
 * server as if nothing were stored.
 */
const READ_DEADLINE_MS = 3_000
/** A store still not open, or one transaction still not finished, after this long is given up for the page. */
const GIVE_UP_MS = 5_000
/** Marks a read that ran out of time, as distinct from one that found nothing. */
const late: SessionEvent[] = []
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

/**
 * Who the stored copy belongs to. `signIn` is new each time the store is claimed empty, so a tab left over
 * from before a sign-out cannot write into what the same account stores after signing in again.
 */
interface OwnerRecord {
  owner: string
  signIn: string
}

interface TranscriptRecord {
  id: string
  savedAt: number
  chars: number
  /** The stored events run from `first` to `cursor`. A later save continues them only if it overlaps that range. */
  first: number
  cursor: number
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

/**
 * Sessions removed from the device for good (deleted here, refused, or no longer allowed on the device), kept
 * in the database so a tab that has not heard yet cannot write a copy, whether or not one existed before.
 * A session is not named: it is recorded as a number made from its id and this sign-in, so an incognito chat
 * leaves nothing here that says which chat it was. A session that is merely missing from one list is not
 * recorded at all, since it may have been created a moment ago, and each tab's own list decides for it.
 */
const FORGOTTEN = "forgotten"
const MAX_FORGOTTEN = 200

async function forgotten(tx: IDBTransaction): Promise<number[]> {
  return (await request(tx.objectStore(STATE).get(FORGOTTEN)) as number[] | undefined) ?? []
}


const newSignIn = (now: number) => `${now.toString(36)}-${Math.random().toString(36).slice(2)}`

/** A 53-bit hash (cyrb53). Two sessions sharing one would only cost the second its copy. */
function markOf(signIn: string | undefined, id: string): number {
  let high = 0xdeadbeef
  let low = 0x41c6ce57
  for (const char of `${signIn}:${id}`) {
    const code = char.codePointAt(0)!
    high = Math.imul(high ^ code, 2654435761)
    low = Math.imul(low ^ code, 1597334677)
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909)
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909)
  return 4294967296 * (2097151 & low) + (high >>> 0)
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
  // The sign-in that is ending, read before its note goes.
  let ended: unknown
  try {
    ended = (JSON.parse(hints?.getItem(HINT) ?? "null") as { signIn?: unknown } | null)?.signIn
  } catch {
    // An unreadable note names no sign-in.
  }
  forgetHint()
  if (!factory) return Promise.resolve()
  let overdue = false
  const clear = async () => {
    try {
      const db = await openDatabase(factory)
      let cleared = false
      try {
        await transact(db, "readwrite", async tx => {
          // The caller stopped waiting, and someone may have signed in since. A clear that arrives this late
          // still removes what the ended sign-in stored, and nothing a later one has. With no note to say
          // which sign-in ended it removes nothing: the next page to open the store finds no note and empties it.
          if (overdue) {
            const record = await request(tx.objectStore(STATE).get("owner")) as OwnerRecord | undefined
            if (!ended || record?.signIn !== ended) return
          }
          for (const store of STORES) tx.objectStore(store).clear()
          cleared = true
        })
      } finally {
        db.close()
      }
      // A tab that was mid-write when this started may have put its hint back.
      if (cleared) forgetHint()
    } catch {
      // Nothing could be stored in a profile whose store cannot be opened.
    }
  }
  return within(clear(), deadlineMs, undefined, () => { overdue = true })
}

export class DeviceSessions {
  private owner: string | undefined
  private signIn: string | undefined
  private readonly now: () => number
  private readonly hints: Hints | undefined
  /** What the hint named when the page started, used until the database has opened and says for itself. */
  private readonly hinted: ReadonlySet<string>
  /** The sign-in the hint named when the page started. A store claimed again since then is a later sign-in's. */
  private readonly startedUnder: string | undefined
  private superseded = false
  private readonly readDeadlineMs: number
  private readonly giveUpMs: number
  private readonly db: Promise<IDBDatabase | null>
  private opened = false
  /** The stored set changed since the hint was last written. */
  private hintStale = false
  /** Transcripts this tab knows are stored. Another tab may have evicted one; a read then finds nothing. */
  private readonly stored = new Set<string>()
  /** Sessions not written again from this page: deleted, not allowed, too large, or a write failed. */
  private readonly skipped = new Set<string>()
  private readonly pending = new Map<string, readonly SessionEvent[]>()
  /**
   * What the latest server list allows, what it names but bars, and which sessions this tab saw go from allowed
   * to barred, until it has been applied to the database.
   */
  private listed: { ids: ReadonlySet<string>; barred: ReadonlySet<string>; turned: Set<string> } | undefined
  /**
   * The sessions the latest server list allows. Once a list has arrived nothing else is written: a session
   * created a moment ago can be missing from a list requested before it, and is written once a later list names it.
   */
  private latest: ReadonlySet<string> | undefined
  private reconciled = false
  private cancelReconcile: (() => void) | undefined
  private cancelTranscriptWrite: (() => void) | undefined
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
    const hint = this.readHint()
    this.hinted = hint.ids
    this.startedUnder = hint.signIn
    this.readDeadlineMs = options.readDeadlineMs ?? READ_DEADLINE_MS
    this.db = this.owner && factory ? this.claim(factory, this.owner).catch(() => null) : Promise.resolve(null)
    // A store that never opens would otherwise make every session wait out the open deadline and queue every write.
    this.giveUpMs = options.giveUpMs ?? GIVE_UP_MS
    const giveUp = setTimeout(() => this.retire(true), this.giveUpMs)
    void this.db.then(db => {
      clearTimeout(giveUp)
      this.opened = true
      if (!db) this.retire(true)
      else if (this.superseded) this.retire(false)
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
    this.listed = undefined
    this.cancelReconcile?.()
    this.cancelTranscriptWrite?.()
    this.cancelReconcile = this.cancelTranscriptWrite = undefined
  }

  private readHint(): { ids: ReadonlySet<string>; signIn?: string } {
    try {
      const hint = JSON.parse(this.hints?.getItem(HINT) ?? "null") as { owner?: unknown; signIn?: unknown; ids?: unknown } | null
      if (!this.owner || hint?.owner !== this.owner || !Array.isArray(hint.ids)) return { ids: new Set() }
      return { ids: new Set(hint.ids as string[]), signIn: typeof hint.signIn === "string" ? hint.signIn : undefined }
    } catch {
      return { ids: new Set() }
    }
  }

  /** Only called right after a transaction confirmed this owner, so it never names another sign-in's sessions. */
  private writeHint() {
    this.hintStale = false
    try {
      this.hints?.setItem(HINT, JSON.stringify({ owner: this.owner, signIn: this.signIn, ids: [...this.stored] }))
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

  /** Opens the store for this owner. Whatever another account or an ended sign-in left behind is removed first. */
  private async claim(factory: IDBFactory, owner: string): Promise<IDBDatabase> {
    const db = await openDatabase(factory)
    await transact(db, "readwrite", async tx => {
      // The page gave this store up while it was opening. Someone else may own it by now, so nothing is touched.
      if (!this.owner) return
      const state = tx.objectStore(STATE)
      const record = await request(state.get("owner")) as OwnerRecord | undefined
      // A store is only taken over as it is when the note says it is this page's own sign-in. A sign-out
      // removes the note at once, even when the store itself could not be emptied in time, so whatever an
      // ended sign-in left behind is removed here, by the next page that opens the store.
      if (record?.owner !== owner || !this.startedUnder) {
        for (const store of STORES) tx.objectStore(store).clear()
        this.signIn = newSignIn(this.now())
        state.put({ owner, signIn: this.signIn } satisfies OwnerRecord, "owner")
        return
      }
      if (this.startedUnder !== record.signIn) {
        // The account signed out and in again while this page was still opening its store.
        this.superseded = true
        return
      }
      this.signIn = record.signIn
      for (const record of await request(tx.objectStore(TRANSCRIPTS).getAll()) as TranscriptRecord[]) {
        if (this.expired(record.savedAt)) dropTranscript(tx, record.id)
        else this.stored.add(record.id)
      }
    })
    return db
  }

  /**
   * Records sessions as removed for good. The record has a bound, and a mark that made room for a newer one
   * would let a tab that never heard of the removal write its copy. So when the record is full this page
   * starts a new sign-in generation instead: every other tab open on the old one stops storing for the rest
   * of its page, and the record starts over with these sessions.
   */
  private async forget(tx: IDBTransaction, ids: readonly string[]) {
    const state = tx.objectStore(STATE)
    const before = await forgotten(tx)
    if (!this.owner) return
    const added = ids.map(id => markOf(this.signIn, id)).filter(mark => !before.includes(mark))
    if (!added.length) return
    if (before.length + added.length <= MAX_FORGOTTEN) {
      state.put([...before, ...added], FORGOTTEN)
      return
    }
    this.signIn = newSignIn(this.now())
    state.put({ owner: this.owner, signIn: this.signIn } satisfies OwnerRecord, "owner")
    state.put(ids.slice(-MAX_FORGOTTEN).map(id => markOf(this.signIn, id)), FORGOTTEN)
    // The note beside the database names the generation a later page may take over.
    this.hintStale = true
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
      let record: OwnerRecord | undefined | null = null
      // Whether the store was this page's when the transaction read it. The work may start a new generation.
      let mine = false
      // A transaction that never ends would hold up everything queued behind it for the rest of the page.
      const stalled = setTimeout(() => this.retire(true), this.giveUpMs)
      try {
        return await transact(db, mode, async tx => {
          record = await request(tx.objectStore(STATE).get("owner")) as OwnerRecord | undefined
          mine = record?.owner === this.owner && record?.signIn === this.signIn
          return mine ? work(tx) : undefined
        })
      } catch {
        return undefined
      } finally {
        clearTimeout(stalled)
        // No owner at all means the store was emptied (a sign-out), so nothing stands behind this page's hint.
        if (!mine) this.retire(record === undefined)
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

  /** Resolves to "slow" when the store did not answer in time, which says nothing about what it holds. */
  async readTranscript(id: string): Promise<SessionEvent[] | "slow" | undefined> {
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
    }), this.readDeadlineMs, late)
    // A read that is only slow (a cold database, a long transcript) sends its session to the server this once.
    // The copy and the store stay as they are.
    if (events === late) return "slow"
    if (events?.length) return events
    this.unremember(id)
    return undefined
  }

  private allowed(id: string) {
    return !this.skipped.has(id) && (!this.latest || this.latest.has(id))
  }

  /** Keeps the newest events given for this session. The write happens shortly after, and once for a burst. */
  saveTranscript(id: string, events: readonly SessionEvent[]) {
    if (!this.owner || !this.allowed(id) || !events.length) return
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
      // The list may have changed while this write waited its turn.
      if (!this.allowed(id)) return []
      // Another tab may know what this one has not heard yet: the session was deleted or may no longer be kept.
      if ((await forgotten(tx)).includes(markOf(this.signIn, id))) return undefined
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
    if (this.allowed(id)) this.remember(id)
    for (const other of evicted) this.unremember(other)
    if (this.hintStale && this.owner) this.writeHint()
  }

  /**
   * Brings the stored transcripts in line with the server's session list. One whose session is gone from the
   * list (deleted here or elsewhere) or may no longer be kept (it became incognito) is removed, whichever tab
   * or earlier visit stored it.
   */
  keepOnly(sessions: readonly Session[]) {
    if (!this.owner) return
    const listed = new Set<string>()
    const barred = new Set<string>()
    for (const session of sessions) {
      if (keptOnDevice(session)) {
        listed.add(session.id)
        continue
      }
      barred.add(session.id)
      // An older answer for this session may still be on its way, and must not store it again.
      this.skipped.add(session.id)
    }
    // Lists still waiting to be applied hand on what they saw turn.
    const turned = this.listed?.turned ?? new Set<string>()
    for (const id of barred) if (this.latest?.has(id)) turned.add(id)
    this.latest = listed
    for (const id of [...this.pending.keys()]) if (!listed.has(id)) this.pending.delete(id)
    this.listed = { ids: listed, barred, turned }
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
      // The database is asked, not this tab's memory: another tab or an earlier visit may have stored these.
      const gone = (await request(tx.objectStore(TRANSCRIPTS).getAllKeys()) as string[]).filter(id => !listed.ids.has(id))
      for (const id of gone) dropTranscript(tx, id)
      // A session the server still lists but no longer allows here stays removed for tabs with an older list:
      // one whose copy was just found, and one this tab saw turn, whose copy another tab may be about to write.
      const barred = [...new Set([...gone.filter(id => listed.barred.has(id)), ...listed.turned])]
      if (barred.length) await this.forget(tx, barred)
      return gone
    }).then(gone => {
      for (const id of gone ?? []) this.unremember(id)
      if (this.hintStale && this.owner) this.writeHint()
    })
  }

  /** Deletes the stored transcript. A later save may store the session again. */
  removeTranscript(id: string): Promise<void> {
    this.pending.delete(id)
    this.unremember(id)
    return this.run("readwrite", async tx => dropTranscript(tx, id)).then(() => {})
  }

  /**
   * Deletes the stored transcript and never stores this session again from this page, or from another tab
   * that has not heard yet.
   */
  forgetTranscript(id: string): Promise<void> {
    this.skipped.add(id)
    this.pending.delete(id)
    this.unremember(id)
    return this.run("readwrite", async tx => {
      dropTranscript(tx, id)
      // Recorded whether or not a copy existed: another tab may hold one it has not written yet.
      await this.forget(tx, [id])
    }).then(() => {})
  }

  /** Writes everything pending now. The page calls this as it is hidden, since a discarded tab gets no later chance. */
  flush(): Promise<void> {
    this.cancelReconcile?.()
    this.cancelTranscriptWrite?.()
    this.cancelReconcile = this.cancelTranscriptWrite = undefined
    this.reconcile()
    this.writeTranscripts()
    return this.queue.then(() => {})
  }
}

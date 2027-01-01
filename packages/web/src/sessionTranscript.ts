import type { Approval, Run, Session, SessionEvent } from "@moyai/shared"
import { createSessionTimeline, type SessionTimeline } from "./components/sessionTimeline"
import type { StreamState } from "./v2-api"

interface RunSettlementBase {
  runId: string
  sessionId: string
  finishedAt: string
  /** Event sequence; only the newest terminal run can explain a stale session status. */
  seq: number
  /** Refresh revision when recorded; only a later-issued snapshot can retire it. */
  revision: number
}

export interface InterruptedRunSettlement extends RunSettlementBase {
  status: Extract<Run["status"], "interrupted">
}

/**
 * A run another terminal event (completion, error) finished. Its final status
 * is the server's to report, so it never rewrites the run or settles the
 * session; it only keeps an older interruption from standing in for it.
 */
export interface UnresolvedFinishedRun extends RunSettlementBase {
  status: null
}

export type FinishedRunSettlement = InterruptedRunSettlement | UnresolvedFinishedRun

/** The event kinds main.tsx treats as ending a run. */
export function isTerminalRunEvent(evt: SessionEvent): boolean {
  return (
    evt.kind === "assistant_message" ||
    evt.kind === "error" ||
    (evt.kind === "status" &&
      (evt.payload.status === "idle" || evt.payload.status === "error" || evt.payload.status === "interrupted"))
  )
}

/**
 * The settlement an interruption event implies for its run. The server only
 * emits this event after persisting the finished run, so the stale run and
 * session a pending metadata fetch would still report can settle immediately.
 */
export function interruptedRunSettlement(evt: SessionEvent, revision = 0): InterruptedRunSettlement | null {
  if (evt.kind !== "status" || evt.payload.status !== "interrupted" || !evt.runId) return null
  return { runId: evt.runId, sessionId: evt.sessionId, status: "interrupted", finishedAt: evt.createdAt, seq: evt.seq, revision }
}

/**
 * Settlements are kept per run until a later-issued refresh acknowledges the
 * finished run or the session view resets: refreshes fetched by other callers
 * (Stop, a follow-up recovery, a load) can land long after the event, and a
 * later terminal event never stands in for an earlier run's. Every terminal
 * event is recorded — an interruption with the settled status it carries, any
 * other with a null status — so a snapshot can tell which run its stale
 * session row belongs to; only an interruption's settlement is returned.
 */
export function recordInterruptedRun(
  settlements: Map<string, FinishedRunSettlement>,
  evt: SessionEvent,
  revision = 0,
): InterruptedRunSettlement | null {
  const settlement = interruptedRunSettlement(evt, revision)
  if (settlement) {
    settlements.set(settlement.runId, settlement)
    return settlement
  }
  if (!evt.runId || !isTerminalRunEvent(evt)) return null
  // A known interruption is already the run's settled status; never widen it.
  if (settlements.get(evt.runId)?.status === "interrupted") return null
  settlements.set(evt.runId, {
    runId: evt.runId, sessionId: evt.sessionId, status: null,
    finishedAt: evt.createdAt, seq: evt.seq, revision,
  })
  return null
}

export function settleFinishedRun<R extends Pick<Run, "id" | "status" | "finishedAt">>(
  runs: R[],
  settlement: InterruptedRunSettlement,
): R[] {
  if (!runs.some(run => run.id === settlement.runId && !run.finishedAt)) return runs
  return runs.map(run => run.id === settlement.runId && !run.finishedAt
    ? { ...run, status: settlement.status, finishedAt: settlement.finishedAt }
    : run)
}

const liveRunStatuses: readonly Run["status"][] = ["queued", "running", "waiting_approval"]
const settledSessionStatuses: readonly Session["status"][] = ["allocating", "running", "waiting_approval"]

function hasLiveRun(
  runs: readonly Pick<Run, "id" | "sessionId" | "status" | "finishedAt">[],
  sessionId: string,
  excludeRunId?: string,
): boolean {
  return runs.some(run => run.sessionId === sessionId && run.id !== excludeRunId &&
    !run.finishedAt && liveRunStatuses.includes(run.status))
}

export function settleSessionStatus<S extends Pick<Session, "id" | "status">>(
  session: S,
  runs: readonly Pick<Run, "id" | "sessionId" | "status" | "finishedAt">[],
  settlement: InterruptedRunSettlement,
): S {
  if (!settledSessionStatuses.includes(session.status)) return session
  return hasLiveRun(runs, session.id, settlement.runId) ? session : { ...session, status: "idle" }
}

/**
 * A run-driven live status with no live run to drive it is still stale; only a
 * snapshot that explains its session status may end a terminal retry.
 */
export function sessionStatusSettled(
  session: Pick<Session, "id" | "status">,
  runs: readonly Pick<Run, "id" | "sessionId" | "status" | "finishedAt">[],
): boolean {
  return !settledSessionStatuses.includes(session.status) || hasLiveRun(runs, session.id)
}

/**
 * A snapshot that raced an interruption can still report the run unfinished, or
 * read the session row before the run finished and then omit the finished run
 * entirely (a metadata refresh returns only unfinished runs). Applied unsettled,
 * either shape would bring the stale spinner and Stop control back. Any run the
 * snapshot shows live on its own keeps the session's controls.
 *
 * The idle override is scoped to the interrupted run: it applies only while the
 * newest terminal run the client has seen is an interruption, since a stale
 * live status can equally belong to a later run that completed or failed and
 * whose authoritative status (idle or failed) only a refresh can report.
 * A settlement is retired once a snapshot from a request issued after its event
 * (`revision` greater than the settlement's) accounts for the run as finished
 * and carries a coherent raw session status — one that is not run-driven live,
 * or that a run the snapshot itself shows live explains; earlier-issued
 * requests can still be reporting pre-interruption state. Coherence is read on
 * the raw session row, never the client-rewritten idle, and runs the client
 * knows finished do not count as live, so a stale-live row keeps every
 * settlement: a later failure's marker survives alongside an older
 * interruption and the next stale snapshot cannot borrow its idle override.
 */
export function settleSessionSnapshot<
  S extends Pick<Session, "id" | "status">,
  R extends Pick<Run, "id" | "sessionId" | "status" | "finishedAt">,
  D extends { session: S; runs: R[] },
>(detail: D, settlements: Map<string, FinishedRunSettlement>, revision = 0): D {
  let runs = detail.runs
  let newest: FinishedRunSettlement | undefined
  for (const settlement of settlements.values()) {
    if (settlement.sessionId !== detail.session.id) continue
    if (!newest || settlement.seq > newest.seq) newest = settlement
    if (settlement.status === "interrupted") runs = settleFinishedRun(runs, settlement)
  }
  if (!newest) return detail
  let session: S = detail.session
  if (newest.status === "interrupted" && settledSessionStatuses.includes(session.status) && !hasLiveRun(runs, session.id)) {
    session = { ...session, status: "idle" }
  }
  if (sessionStatusSettled(detail.session, runs)) {
    for (const settlement of settlements.values()) {
      if (settlement.sessionId !== detail.session.id || revision <= settlement.revision) continue
      if (!detail.runs.some(run => run.id === settlement.runId && !run.finishedAt)) settlements.delete(settlement.runId)
    }
  }
  if (runs === detail.runs && session === detail.session) return detail
  return { ...detail, runs, session }
}

export async function openCreatedSession<S extends { id: string }>(
  create: () => Promise<{ session: S; event?: SessionEvent | null; run?: Run | null }>,
  /** Null while the new-session composer that sent this is still open. */
  activeSessionId: () => string | null | undefined,
  open: (detail: { session: S; events: SessionEvent[]; runs: Run[]; approvals: Approval[] }) => void,
  generation: { current: number },
) {
  const submitted = ++generation.current
  const { session, event, run } = await create()
  if (submitted !== generation.current || activeSessionId() !== null) return
  open({ session, events: event ? [event] : [], runs: run ? [run] : [], approvals: [] })
}

const MAX_CACHED_TRANSCRIPTS = 2
// Long agent sessions run to several megabytes of tool output, and they are the ones that cost most to fetch again.
const MAX_CACHED_TRANSCRIPT_CHARS = 8_000_000

/**
 * About how many characters a value takes as JSON. It walks the value instead of writing it out, so leaving a
 * session of several megabytes builds no string of that size on the way to the next one.
 */
function jsonSize(value: unknown): number {
  if (typeof value === "string") return value.length + 2
  if (value === null || typeof value !== "object") return 8
  let size = 2
  if (Array.isArray(value)) {
    for (const item of value) size += jsonSize(item) + 1
    return size
  }
  for (const key in value) size += key.length + 4 + jsonSize((value as Record<string, unknown>)[key])
  return size
}

export class SessionTranscriptCache {
  private readonly entries = new Map<string, SessionEvent[]>()

  /**
   * Whether a transcript is kept for a session about to open. It becomes the
   * newest, so closing the session on screen cannot push it out first.
   */
  keep(id: string): boolean {
    const events = this.entries.get(id)
    if (!events) return false
    this.entries.delete(id)
    this.entries.set(id, events)
    return true
  }

  take(id: string): SessionEvent[] | undefined {
    const events = this.entries.get(id)
    this.entries.delete(id)
    return events
  }

  remember(id: string, events: SessionEvent[]) {
    let size = 0
    for (const event of events) {
      size += jsonSize(event)
      if (size > MAX_CACHED_TRANSCRIPT_CHARS) return
    }

    this.entries.set(id, events)
    if (this.entries.size > MAX_CACHED_TRANSCRIPTS) {
      const oldest = this.entries.keys().next()
      if (!oldest.done) this.entries.delete(oldest.value)
    }
  }
}

/**
 * The menu's row for a session whose remembered transcript can be shown before its metadata loads: a current copy
 * of a person's own session. Bot chats and sessions someone else shared carry fields only that metadata has, a
 * session waiting on an approval is shown together with the request, and a Slack conversation is only whole
 * once its thread has been read. A link to one of its approvals waits too, whatever the row says: the row can
 * be behind, and the view would otherwise open without the request the link points at and ask for it again.
 */
export function rememberedSessionRow<S extends Pick<Session, "id" | "userId" | "botId" | "isBotChat" | "status">>(
  sessions: readonly S[],
  id: string,
  accountId: string | undefined,
  slack: boolean,
  approvalLinked = false,
): S | undefined {
  const row = sessions.find(session => session.id === id)
  return row && row.userId === accountId && !row.botId && !row.isBotChat && row.status !== "waiting_approval"
    && !slack && !approvalLinked ? row : undefined
}

/**
 * Whether remembered events show a Slack conversation. The list of Slack sessions is read separately and can be
 * behind, and a message that came from Slack or a change made there says so by itself.
 */
export function fromSlack(events: readonly SessionEvent[]): boolean {
  return events.some(event => event.kind === "conversation_changed" || Boolean(event.payload.source))
}

/** How long a detail requested on a press waits for the click that opens the session. */
const MAX_PREFETCH_AGE_MS = 2_000

/**
 * Requests a session's detail when a press on its row begins, so the answer is
 * on its way before the click that opens it. It holds one request at a time and
 * never lets one run unclaimed: a press on another row, one that turns into a
 * scroll, or one no click follows aborts the request and its download.
 */
export class SessionDetailPrefetch<D> {
  private pending?: { id: string; detail: Promise<D>; expiry: ReturnType<typeof setTimeout>; abort: () => void }

  constructor(
    private readonly load: (id: string, signal: AbortSignal) => Promise<D>,
    private readonly maxAgeMs = MAX_PREFETCH_AGE_MS,
  ) {}

  start(id: string) {
    if (this.pending?.id === id) return
    this.drop(true)
    const controller = new AbortController()
    const detail = this.load(id, controller.signal)
    const entry = { id, detail, expiry: setTimeout(() => this.cancel(id), this.maxAgeMs), abort: () => controller.abort() }
    this.pending = entry
    // A failed request is dropped, so opening the session asks again and reports its own error.
    detail.catch(() => {
      if (this.pending === entry) this.drop(false)
    })
  }

  /** Stops the request made for this session, or whichever one is out when no session is named. */
  cancel(id?: string) {
    if (id === undefined || this.pending?.id === id) this.drop(true)
  }

  /** Hands over the request made for this session, once. From here it is the caller's and is never aborted. */
  take(id: string): Promise<D> | undefined {
    if (this.pending?.id !== id) return
    const { detail } = this.pending
    this.drop(false)
    return detail
  }

  private drop(abort: boolean) {
    if (!this.pending) return
    clearTimeout(this.pending.expiry)
    if (abort) this.pending.abort()
    this.pending = undefined
  }
}

/**
 * Resolves once the frame being prepared has been drawn, or after a short wait when no frame comes, as in a
 * hidden tab. An answer that is already here waits for this, so it cannot hold back the paint of the tap.
 */
export function afterPaint(
  requestFrame: (callback: () => void) => unknown = callback => requestAnimationFrame(callback),
  setTimer: (callback: () => void, delay: number) => unknown = (callback, delay) => setTimeout(callback, delay),
): Promise<void> {
  return new Promise(resolve => {
    // A frame's callback runs before the frame is drawn, and a timer it sets runs after.
    requestFrame(() => setTimer(resolve, 0))
    setTimer(resolve, 100)
  })
}

export function transcriptCursor(events: readonly SessionEvent[]): number {
  return events.at(-1)?.seq ?? 0
}

export function appendSessionEvent(events: SessionEvent[], event: SessionEvent): boolean {
  if (event.seq <= transcriptCursor(events)) return false
  events.push(event)
  return true
}

/** How long a failed request for earlier history waits before it is tried again, at first and at most. */
const HISTORY_RETRY_MS = 1000
const HISTORY_RETRY_MAX_MS = 30_000
/** Events in the first page of earlier history. Each later page doubles, up to the most the server returns, so a very long log is indexed a few times and not once per small page. */
const HISTORY_PAGE = 500
const HISTORY_PAGE_MAX = 2000

export interface OpenSessionTranscript<D extends { events: SessionEvent[] }> {
  id: string
  cache: SessionTranscriptCache
  initial?: D
  revision: { issued: { current: number }; applied: { current: number } }
  /**
   * A cached transcript is only ever revalidated with `metadataOnly = true`. A full load may hold only the
   * latest events: `eventsAfter` is the cursor they start after, and anything above 0 leaves history to read.
   */
  getSession: (id: string, metadataOnly: boolean) => Promise<D & { eventsAfter?: number }>
  /** The page of up to `limit` events that ends just before `before`, oldest first, and the cursor it starts after. */
  getHistory?: (id: string, before: number, limit: number, signal: AbortSignal) => Promise<{ events: SessionEvent[]; eventsAfter: number }>
  /** Calls back once everything loaded so far is on screen, and returns how to cancel that. Without it history loads at once. */
  whenDrawn?: (callback: () => void) => () => void
  subscribe: (
    id: string,
    afterSeq: number,
    onEvent: (evt: SessionEvent) => void,
    onStateChange?: (state: StreamState) => void,
  ) => () => void
  requestFrame: (callback: () => void) => number
  cancelFrame: (handle: number) => void
  /** Applies current session metadata, runs and approvals before the first timeline and stream. */
  onLoaded: (detail: D) => void
  /**
   * A remembered transcript is about to open. Return true once the view can show this session from what the
   * caller already knows, and the transcript draws right away instead of after the metadata request. Return a
   * promise instead to also keep the metadata back until it settles, so that draw reaches the screen first.
   */
  onRemembered?: (events: readonly SessionEvent[]) => boolean | Promise<void>
  /**
   * Requests a coalesced authoritative metadata refresh: the load either omitted
   * runs for events it returned, or lost the revision race so its own metadata
   * could not apply. Called at most once per load.
   */
  onMissingRuns?: () => void
  onTimeline: (timeline: SessionTimeline) => void
  /** The timeline once a page of earlier history joined it. Nothing on screen waits for it, so it can be drawn with less urgency. Defaults to `onTimeline`. */
  onHistory?: (timeline: SessionTimeline) => void
  /** An event the transcript accepted; stale or duplicate sequences never reach this. */
  onEvent: (evt: SessionEvent) => void
  onStreamState?: (state: StreamState) => void
  /** A caller-requested reconnect, called just before the stream reopens. */
  onReconnect?: () => void
  onError: (error: Error) => void
}

/**
 * Loads a session transcript (from the cache plus a metadata-only request when
 * possible), then streams only events after the last one received. A long one
 * opens on its latest events and reads the earlier ones afterwards. Closing
 * puts a whole transcript back in the cache for the next visit. A remembered
 * transcript can draw before its metadata arrives, and its stream opens
 * alongside that request. What the stream delivers waits for the metadata.
 */
export function openSessionTranscript<D extends { events: SessionEvent[]; runs: { id: string }[] }>(options: OpenSessionTranscript<D>) {
  const { id, cache, revision } = options
  let closed = false
  let unsubscribe: (() => void) | null = null
  let frame: number | undefined
  let transcript = cache.take(id)
  let reopen: (() => void) | null = null
  let project: ((events: SessionEvent[]) => SessionEvent[]) | undefined
  let redraw: (() => void) | undefined
  let timeline: ReturnType<typeof createSessionTimeline> | undefined
  // Events up to this cursor are still on the server. Only a whole transcript may be cached.
  let missing = 0
  let retry: ReturnType<typeof setTimeout> | undefined
  let cancelWait: (() => void) | undefined
  const history = new AbortController()
  // Keep the cursor and cache on the original event log. Shared history
  // can change independently, without reopening SSE or replaying callbacks.
  const draw = (events: SessionEvent[]) => {
    const index = () => {
      const shown = project?.(events) ?? events
      // A projection can add messages of its own, which have no sequence. Those it puts ahead of the loaded
      // part wait for the events they belong with, or they would show twice once those arrive.
      const loaded = missing > 0 && project ? shown.findIndex(event => event.seq > 0) : 0
      return createSessionTimeline(loaded > 0 ? shown.slice(loaded) : shown)
    }
    const drawn = timeline = index()
    redraw = () => {
      timeline = index()
      options.onTimeline(timeline.snapshot())
    }
    options.onTimeline(drawn.snapshot())
    return index
  }
  // What a stream opened ahead of the metadata delivers is kept here, in order, until the metadata has applied.
  let held: (() => void)[] | undefined
  const deliver = (run: () => void) => {
    if (held) held.push(run)
    else run()
  }
  const connect = (events: SessionEvent[], index: ReturnType<typeof draw>) => {
    unsubscribe?.()
    unsubscribe = options.subscribe(
      id,
      transcriptCursor(events),
      evt => deliver(() => {
        if (closed || !appendSessionEvent(events, evt)) return
        const reindex = project && (evt.kind === "conversation_changed" || (evt.kind === "user_message" && evt.payload.source))
        if (reindex) timeline = index()
        if ((reindex || timeline!.append(evt)) && frame === undefined) {
          frame = options.requestFrame(() => {
            frame = undefined
            options.onTimeline(timeline!.snapshot())
          })
        }
        options.onEvent(evt)
      }),
      state => deliver(() => {
        if (!closed) options.onStreamState?.(state)
      }),
    )
  }

  const remembered = transcript
  const loadRevision = ++revision.issued.current
  const load: Promise<D & { eventsAfter?: number }> = options.initial
    ? Promise.resolve(options.initial)
    : remembered
    ? options.getSession(id, true).then(state => ({ ...state, events: remembered }))
    : options.getSession(id, false)
  let early: ReturnType<typeof draw> | undefined
  let onScreen: Promise<void> | undefined
  let loaded = false
  // A caller that can show a remembered transcript early already knows where its stream resumes, so the stream
  // opens alongside the metadata request. The index it needs is the one the first draw makes.
  let index: ReturnType<typeof draw> | undefined
  if (remembered && !options.initial && options.onRemembered) {
    held = []
    connect(remembered, () => index!())
  }
  // Waits for the next frame, so the tap that opened this is answered on screen before the transcript renders.
  // Metadata that is back by then draws the transcript itself, as on a first visit.
  const opening = remembered && !options.initial && options.onRemembered ? options.requestFrame(() => {
    const shown = !closed && !loaded && options.onRemembered!(remembered)
    if (!shown) return
    index = early = draw(remembered)
    if (shown !== true) onScreen = shown
  }) : undefined
  void load.then(async detail => {
    await onScreen
    if (closed) return
    loaded = true
    let stale = true
    applySessionRevision(loadRevision, revision.applied, () => {
      stale = false
      options.onLoaded(detail)
    })
    if (stale) {
      // A later-issued refresh already applied, possibly from an older server
      // snapshot than this response. The events below still load and the stream
      // resumes after them, so a completion or approval they carry is never
      // replayed; only a fresh metadata snapshot can reconcile runs and approvals.
      options.onMissingRuns?.()
    } else if (!remembered && options.onMissingRuns) {
      const loadedRunIds = new Set(detail.runs.map(run => run.id))
      if (detail.events.some(event => event.kind === "user_message" && event.runId && !loadedRunIds.has(event.runId))) {
        options.onMissingRuns()
      }
    }
    transcript = detail.events
    if (!remembered && !options.initial && options.getHistory) missing = Math.max(0, detail.eventsAfter ?? 0)
    // A transcript drawn early is this same event log, so it is neither indexed nor drawn again.
    const drawn = index = early ?? draw(detail.events)
    reopen = () => {
      options.onReconnect?.()
      connect(detail.events, drawn)
    }
    const waiting = held
    held = undefined
    if (waiting) for (const run of waiting) run()
    else connect(detail.events, drawn)
    // Earlier pages arrive newest first. Each is indexed together with everything after it, so runs, tools,
    // files and pages come out as a full load would show them. The stream keeps appending meanwhile.
    // The reader opened the session for its latest messages, so each page waits until what is loaded has been drawn.
    let limit = HISTORY_PAGE
    const readHistory = (shown: boolean, wait = HISTORY_RETRY_MS) => {
      if (missing <= 0 || closed) return
      const read = async () => {
        cancelWait = undefined
        let page: Awaited<ReturnType<NonNullable<typeof options.getHistory>>>
        try {
          page = await options.getHistory!(id, missing + 1, limit, history.signal)
        } catch (error) {
          // The latest messages are already on screen, so a failed page is asked for again instead of failing the session.
          // A refusal is final: the session is gone or no longer shared, which the stream and the next refresh report.
          const status = (error as { status?: unknown } | null)?.status
          const refused = typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429
          if (!closed && !refused) retry = setTimeout(() => readHistory(true, Math.min(wait * 2, HISTORY_RETRY_MAX_MS)), wait)
          return
        }
        if (closed) return
        const earlier = page.events.filter(event => event.seq <= missing)
        // A page that does not reach further back would be asked for forever.
        missing = page.eventsAfter < missing ? Math.max(0, page.eventsAfter) : 0
        limit = Math.min(limit * 2, HISTORY_PAGE_MAX)
        if (earlier.length) {
          detail.events.unshift(...earlier)
          timeline = drawn()
          ;(options.onHistory ?? options.onTimeline)(timeline.snapshot())
        }
        // Only a page that put something new on screen is worth waiting for.
        readHistory(!earlier.length)
      }
      if (!shown && options.whenDrawn) cancelWait = options.whenDrawn(() => { void read() })
      else void read()
    }
    readHistory(false)
  }).catch(error => {
    // A stream opened ahead of metadata that never came has nothing to deliver to, and a failed load is not
    // followed by an early draw.
    if (held) unsubscribe?.()
    loaded = true
    if (!closed) options.onError(error)
  })

  return {
    present(next: typeof project) {
      if (closed || next === project) return
      project = next
      redraw?.()
    },
    reconnect() {
      if (!closed) reopen?.()
    },
    close() {
      closed = true
      reopen = null
      if (frame !== undefined) options.cancelFrame(frame)
      if (opening !== undefined) options.cancelFrame(opening)
      cancelWait?.()
      clearTimeout(retry)
      history.abort()
      unsubscribe?.()
      if (transcript && !missing) cache.remember(id, transcript)
    },
  }
}

export function applySessionRevision(revision: number, applied: { current: number }, apply: () => void) {
  if (revision <= applied.current) return
  applied.current = revision
  apply()
}

/**
 * Applies a change the server has saved as the newest revision, so a snapshot requested before the save cannot
 * undo it. A save that lands after its session was left is not applied and leaves the revisions alone, so the
 * session now open does not see its own load as stale.
 */
export function applySavedChange(
  isCurrent: () => boolean,
  issued: { current: number },
  applied: { current: number },
  apply: () => void,
): boolean {
  if (!isCurrent()) return false
  applySessionRevision(++issued.current, applied, apply)
  return true
}

export async function refreshSessionSnapshot<D>(
  load: () => Promise<D>,
  issued: { current: number },
  applied: { current: number },
  isCurrent: () => boolean,
  apply: (detail: D, revision: number) => void,
) {
  if (!isCurrent()) return
  const revision = ++issued.current
  const detail = await load()
  if (isCurrent()) applySessionRevision(revision, applied, () => apply(detail, revision))
}

/** Marks a choice made on a session shown before its metadata, in the place of that metadata's key. */
const EARLY = "before the answer"

/**
 * Adopt the model on a harness change, preserving local model picks on ordinary
 * refreshes. Bot chats also persist model-only changes immediately.
 * The caller clears `initialized` when leaving to no session, and when it shows
 * a session before its metadata so that the metadata makes the first choice.
 * A choice made by hand in that gap stands: a model as long as the session runs the harness it was picked for,
 * and a harness whatever the metadata names, since the person chose it over the one shown.
 */
export function initializeSessionChoice(
  initialized: { current: string | null },
  session: { id: string; isBotChat?: boolean; harnessId: string; modelId: string },
  setChoice: (choice: { harnessId: string; modelId: string }) => void,
) {
  const key = JSON.stringify([session.id, session.harnessId])
  const kept = [key, JSON.stringify([session.id, session.harnessId, EARLY]), JSON.stringify([session.id, null, EARLY])]
    .includes(initialized.current ?? "")
  initialized.current = key
  if (kept && !session.isBotChat) return
  setChoice({ harnessId: session.harnessId, modelId: session.modelId })
}

/**
 * A harness or model picked by hand on a session shown before its metadata stands when the metadata arrives.
 * `harnessPicked` says the harness itself was chosen, which then holds even when the row that was shown turns
 * out to be behind on the harness. A session that has its metadata is left alone.
 */
export function keepSessionChoice(
  initialized: { current: string | null },
  shown: { id: string; harnessId: string } | null | undefined,
  harnessPicked = false,
) {
  if (!shown) return
  const model = JSON.stringify([shown.id, shown.harnessId, EARLY]), harness = JSON.stringify([shown.id, null, EARLY])
  if (initialized.current === null) initialized.current = harnessPicked ? harness : model
  else if (harnessPicked && initialized.current === model) initialized.current = harness
}

/**
 * The model a message asks for. A session shown before its metadata, with no pick made by hand, names none, so
 * the server keeps the session's own model and a menu row that is behind cannot change it.
 */
export function messageModel(initialized: { current: string | null }, botChat: boolean | undefined, selected: string) {
  return botChat || initialized.current === null ? undefined : selected
}

export async function applySubmittedRun(
  send: () => Promise<Run | undefined>,
  issued: { current: number },
  applied: { current: number },
  isCurrent: () => boolean,
  addRun: (run: Run) => void,
  refresh: () => Promise<void>,
) {
  const revision = ++issued.current
  const run = await send()
  if (!isCurrent()) return
  if (!run || issued.current !== revision) {
    // A snapshot taken during the send may predate the run or omit it because it finished.
    await refresh()
    return
  }
  applySessionRevision(++issued.current, applied, () => addRun(run))
}

export function interruptibleRunId(runs: readonly Run[], sessionId: string | null | undefined) {
  if (!sessionId) return
  return runs.find(run => run.sessionId === sessionId && !run.finishedAt &&
    (run.status === "running" || run.status === "waiting_approval"))?.id
}

export function coalesceSessionRefresh(refresh: () => Promise<void>, isClosed: () => boolean) {
  let inFlight = false
  let pending = false
  return async () => {
    if (isClosed()) return
    if (inFlight) {
      pending = true
      return
    }
    inFlight = true
    try {
      do {
        pending = false
        await refresh()
      } while (pending && !isClosed())
    } finally {
      inFlight = false
    }
  }
}

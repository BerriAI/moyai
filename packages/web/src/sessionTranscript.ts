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
 * The list's row for a session, when it can stand in for the session until its
 * detail arrives. A bot chat or a teammate's session needs fields that only the
 * detail carries.
 */
export function listedSessionToShow<S extends { id: string; botId?: string | null; isBotChat?: boolean; sharedBy?: string | null }>(
  sessions: readonly S[],
  id: string,
): S | undefined {
  const listed = sessions.find(session => session.id === id)
  return listed && !listed.botId && !listed.isBotChat && !listed.sharedBy ? listed : undefined
}

/**
 * The composer's choice once the answer for a session shown from its list row
 * arrives. The answer's harness and model replace the row's when the row was
 * behind it, unless the person has picked since: `fromRow` is the very choice
 * the row set, so any pick, which makes a new one, is kept.
 */
export function choiceAfterAnswer<C extends { harnessId: string; modelId: string }>(
  current: C,
  fromRow: C | null,
  shown: { id: string; harnessId: string; modelId: string } | null,
  answer: { id: string; harnessId: string; modelId: string },
): C | { harnessId: string; modelId: string } {
  const behind = shown?.id === answer.id && (shown.harnessId !== answer.harnessId || shown.modelId !== answer.modelId)
  return behind && current === fromRow ? { harnessId: answer.harnessId, modelId: answer.modelId } : current
}

/**
 * Whether a session already on screen says everything a fresh snapshot does, so
 * applying the snapshot would change nothing. Fields only the shown one has,
 * such as the list row's last message, are left alone.
 */
export function sessionAgrees(shown: object, fresh: object): boolean {
  const known = shown as Record<string, unknown>
  return Object.entries(fresh).every(([key, value]) => JSON.stringify(known[key] ?? null) === JSON.stringify(value ?? null))
}

export function transcriptCursor(events: readonly SessionEvent[]): number {
  return events.at(-1)?.seq ?? 0
}

export function appendSessionEvent(events: SessionEvent[], event: SessionEvent): boolean {
  if (event.seq <= transcriptCursor(events)) return false
  events.push(event)
  return true
}

export interface OpenSessionTranscript<D extends { events: SessionEvent[] }> {
  id: string
  cache: SessionTranscriptCache
  initial?: D
  revision: { issued: { current: number }; applied: { current: number } }
  /** A cached transcript is only ever revalidated with `metadataOnly = true`. */
  getSession: (id: string, metadataOnly: boolean) => Promise<D>
  subscribe: (
    id: string,
    afterSeq: number,
    onEvent: (evt: SessionEvent) => void,
    onStateChange?: (state: StreamState) => void,
  ) => () => void
  requestFrame: (callback: () => void) => number
  cancelFrame: (handle: number) => void
  /**
   * Called once the tap has painted, when a transcript kept from the last visit is
   * still waiting for its request. Returning true says the caller is now showing the
   * session, so the kept transcript draws at once instead of after the request.
   */
  onRemembered?: () => boolean
  /** Applies current session metadata, runs and approvals before the stream, and before the first timeline unless it already drew. */
  onLoaded: (detail: D) => void
  /**
   * Requests a coalesced authoritative metadata refresh: the load either omitted
   * runs for events it returned, or lost the revision race so its own metadata
   * could not apply. Called at most once per load.
   */
  onMissingRuns?: () => void
  onTimeline: (timeline: SessionTimeline) => void
  /** An event the transcript accepted; stale or duplicate sequences never reach this. */
  onEvent: (evt: SessionEvent) => void
  onStreamState?: (state: StreamState) => void
  /** A caller-requested reconnect, called just before the stream reopens. */
  onReconnect?: () => void
  onError: (error: Error) => void
}

/**
 * Loads a session transcript (from the cache plus a metadata-only request when
 * possible), then streams only events after the last one received. Closing
 * puts the transcript back in the cache for the next visit.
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

  const remembered = transcript
  const draw = (events: SessionEvent[]) => {
    // Keep the cursor and cache on the original event log. Shared history
    // can change independently, without reopening SSE or replaying callbacks.
    const index = () => createSessionTimeline(project?.(events) ?? events)
    const view = { index, timeline: index() }
    redraw = () => {
      view.timeline = index()
      options.onTimeline(view.timeline.snapshot())
    }
    options.onTimeline(view.timeline.snapshot())
    return view
  }
  let early: ReturnType<typeof draw> | undefined
  // The first frame is the paint of the tap that opened the session. The kept transcript draws on the one after,
  // so indexing a long transcript cannot hold that paint back.
  // An empty one has nothing to draw, and its session may be a draft that only the answer can describe.
  let earlyFrame = remembered?.length && !options.initial && options.onRemembered
    ? options.requestFrame(() => {
        earlyFrame = options.requestFrame(() => {
          earlyFrame = undefined
          if (options.onRemembered?.()) early = draw(remembered)
        })
      })
    : undefined
  const cancelEarlyFrame = () => {
    if (earlyFrame !== undefined) options.cancelFrame(earlyFrame)
    earlyFrame = undefined
  }
  const loadRevision = ++revision.issued.current
  const load: Promise<D> = options.initial
    ? Promise.resolve(options.initial)
    : remembered
    ? options.getSession(id, true).then(state => ({ ...state, events: remembered }))
    : options.getSession(id, false)
  void load.then(detail => {
    if (closed) return
    cancelEarlyFrame()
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
    const view = early ?? draw(detail.events)
    const open = () => {
      unsubscribe?.()
      unsubscribe = options.subscribe(
        id,
        transcriptCursor(detail.events),
        evt => {
          if (closed || !appendSessionEvent(detail.events, evt)) return
          const reindex = project && (evt.kind === "conversation_changed" || (evt.kind === "user_message" && evt.payload.source))
          if (reindex) view.timeline = view.index()
          if ((reindex || view.timeline.append(evt)) && frame === undefined) {
            frame = options.requestFrame(() => {
              frame = undefined
              options.onTimeline(view.timeline.snapshot())
            })
          }
          options.onEvent(evt)
        },
        state => {
          if (!closed) options.onStreamState?.(state)
        },
      )
    }
    reopen = () => {
      options.onReconnect?.()
      open()
    }
    open()
  }).catch(error => {
    if (closed) return
    cancelEarlyFrame()
    options.onError(error)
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
      cancelEarlyFrame()
      if (frame !== undefined) options.cancelFrame(frame)
      unsubscribe?.()
      if (transcript) cache.remember(id, transcript)
    },
  }
}

export function applySessionRevision(revision: number, applied: { current: number }, apply: () => void) {
  if (revision <= applied.current) return
  applied.current = revision
  apply()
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

/**
 * Adopt the model on a harness change, preserving local model picks on ordinary
 * refreshes. Bot chats also persist model-only changes immediately.
 * The caller clears `initialized` only when leaving to no session.
 */
export function initializeSessionChoice(
  initialized: { current: string | null },
  session: { id: string; isBotChat?: boolean; harnessId: string; modelId: string },
  setChoice: (choice: { harnessId: string; modelId: string }) => void,
) {
  const key = JSON.stringify([session.id, session.harnessId])
  if (initialized.current === key && !session.isBotChat) return
  initialized.current = key
  setChoice({ harnessId: session.harnessId, modelId: session.modelId })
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

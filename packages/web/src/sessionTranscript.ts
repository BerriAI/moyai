import type { Approval, Run, Session, SessionEvent } from "@moyai/shared"
import { createSessionTimeline, type SessionTimeline } from "./components/sessionTimeline"
import type { StreamState } from "./v2-api"

export interface FinishedRunSettlement {
  runId: string
  sessionId: string
  status: Extract<Run["status"], "interrupted">
  finishedAt: string
}

/**
 * The settlement an interruption event implies for its run. The server only
 * emits this event after persisting the finished run, so the stale run and
 * session a pending metadata fetch would still report can settle immediately.
 */
export function interruptedRunSettlement(evt: SessionEvent): FinishedRunSettlement | null {
  if (evt.kind !== "status" || evt.payload.status !== "interrupted" || !evt.runId) return null
  return { runId: evt.runId, sessionId: evt.sessionId, status: "interrupted", finishedAt: evt.createdAt }
}

/**
 * Settlements are kept per run until the session view resets: refreshes fetched
 * by other callers (Stop, a follow-up recovery, a load) can land long after the
 * event, and a later terminal event never stands in for an earlier run's.
 */
export function recordInterruptedRun(
  settlements: Map<string, FinishedRunSettlement>,
  evt: SessionEvent,
): FinishedRunSettlement | null {
  const settlement = interruptedRunSettlement(evt)
  if (settlement) settlements.set(settlement.runId, settlement)
  return settlement
}

export function settleFinishedRun<R extends Pick<Run, "id" | "status" | "finishedAt">>(
  runs: R[],
  settlement: FinishedRunSettlement,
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
  settlement: FinishedRunSettlement,
): S {
  if (!settledSessionStatuses.includes(session.status)) return session
  return hasLiveRun(runs, session.id, settlement.runId) ? session : { ...session, status: "idle" }
}

/**
 * A snapshot that raced an interruption can still report the run unfinished, or
 * read the session row before the run finished and then omit the finished run
 * entirely (a metadata refresh returns only unfinished runs). Applied unsettled,
 * either shape would bring the stale spinner and Stop control back. Any run the
 * snapshot shows live on its own keeps the session's controls.
 */
export function settleSessionSnapshot<
  S extends Pick<Session, "id" | "status">,
  R extends Pick<Run, "id" | "sessionId" | "status" | "finishedAt">,
  D extends { session: S; runs: R[] },
>(detail: D, settlements: ReadonlyMap<string, FinishedRunSettlement>): D {
  let runs = detail.runs
  let pending = false
  for (const settlement of settlements.values()) {
    if (settlement.sessionId !== detail.session.id) continue
    pending = true
    runs = settleFinishedRun(runs, settlement)
  }
  if (!pending) return detail
  let session: S = detail.session
  if (settledSessionStatuses.includes(session.status) && !hasLiveRun(runs, session.id)) {
    session = { ...session, status: "idle" }
  }
  if (runs === detail.runs && session === detail.session) return detail
  return { ...detail, runs, session }
}

export async function openCreatedSession<S extends { id: string }>(
  create: () => Promise<{ session: S; event?: SessionEvent | null; run?: Run | null }>,
  activeSessionId: () => string | null,
  open: (detail: { session: S; events: SessionEvent[]; runs: Run[]; approvals: Approval[] }) => void,
  generation: { current: number },
) {
  const submitted = ++generation.current
  const { session, event, run } = await create()
  if (submitted !== generation.current || activeSessionId() !== null) return
  open({ session, events: event ? [event] : [], runs: run ? [run] : [], approvals: [] })
}

const MAX_CACHED_TRANSCRIPTS = 2
const MAX_CACHED_TRANSCRIPT_CHARS = 1_000_000

export class SessionTranscriptCache {
  private readonly entries = new Map<string, SessionEvent[]>()

  take(id: string): SessionEvent[] | undefined {
    const events = this.entries.get(id)
    this.entries.delete(id)
    return events
  }

  remember(id: string, events: SessionEvent[]) {
    let size = 0
    for (const event of events) {
      size += JSON.stringify(event).length
      if (size > MAX_CACHED_TRANSCRIPT_CHARS) return
    }

    this.entries.set(id, events)
    if (this.entries.size > MAX_CACHED_TRANSCRIPTS) {
      const oldest = this.entries.keys().next()
      if (!oldest.done) this.entries.delete(oldest.value)
    }
  }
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
  /** Applies current session metadata, runs and approvals before the first timeline and stream. */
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
  const loadRevision = ++revision.issued.current
  const load: Promise<D> = options.initial
    ? Promise.resolve(options.initial)
    : remembered
    ? options.getSession(id, true).then(state => ({ ...state, events: remembered }))
    : options.getSession(id, false)
  void load.then(detail => {
    if (closed) return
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
    // Keep the cursor and cache on the original event log. Shared history
    // can change independently, without reopening SSE or replaying callbacks.
    const index = () => createSessionTimeline(project?.(detail.events) ?? detail.events)
    let timeline = index()
    redraw = () => {
      timeline = index()
      options.onTimeline(timeline.snapshot())
    }
    options.onTimeline(timeline.snapshot())
    const open = () => {
      unsubscribe?.()
      unsubscribe = options.subscribe(
        id,
        transcriptCursor(detail.events),
        evt => {
          if (closed || !appendSessionEvent(detail.events, evt)) return
          const reindex = project && (evt.kind === "conversation_changed" || (evt.kind === "user_message" && evt.payload.source))
          if (reindex) timeline = index()
          if ((reindex || timeline.append(evt)) && frame === undefined) {
            frame = options.requestFrame(() => {
              frame = undefined
              options.onTimeline(timeline.snapshot())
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

/**
 * Adopts the harness/model choice from the first snapshot of each session, keyed
 * by session id so later refreshes of the same session (send, interrupt, a retry
 * after a failed load) never clobber a selection the user changed in between.
 * The caller clears `initialized` only when leaving to no session.
 */
export function initializeSessionChoice(
  initialized: { current: string | null },
  session: { id: string; isBotChat?: boolean; harnessId: string; modelId: string },
  setChoice: (choice: { harnessId: string; modelId: string }) => void,
) {
  if (initialized.current === session.id) return
  initialized.current = session.id
  if (!session.isBotChat) setChoice({ harnessId: session.harnessId, modelId: session.modelId })
}

export async function applySubmittedRun(
  send: () => Promise<Run>,
  issued: { current: number },
  applied: { current: number },
  isCurrent: () => boolean,
  addRun: (run: Run) => void,
  refresh: () => Promise<void>,
) {
  const revision = ++issued.current
  const run = await send()
  if (!isCurrent()) return
  if (issued.current !== revision) {
    // A snapshot taken during the send may predate the run or omit it because it finished.
    await refresh()
    return
  }
  applySessionRevision(++issued.current, applied, () => addRun(run))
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

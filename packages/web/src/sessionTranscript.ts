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
const MAX_CACHED_TRANSCRIPT_CHARS = 1_000_000
/** A device copy this many events behind the server is downloaded again instead of replayed one by one. */
const MAX_CATCH_UP_EVENTS = 500
/** How long the replay of what a device copy is missing may take before the transcript is downloaded instead. */
const CATCH_UP_DEADLINE_MS = 5_000

/** Where transcripts outlive the page. `DeviceSessions` is the real one; the default keeps nothing. */
export interface TranscriptDevice {
  hasTranscript(id: string): boolean
  /** "slow" means the device did not answer in time, which says nothing about the copy. */
  readTranscript(id: string): Promise<SessionEvent[] | "slow" | undefined>
  saveTranscript(id: string, events: readonly SessionEvent[]): void
  removeTranscript(id: string): Promise<void>
  forgetTranscript(id: string): Promise<void>
}

const noDevice: TranscriptDevice = {
  hasTranscript: () => false,
  readTranscript: async () => undefined,
  saveTranscript: () => {},
  removeTranscript: async () => {},
  forgetTranscript: async () => {},
}

export class SessionTranscriptCache {
  private readonly entries = new Map<string, SessionEvent[]>()

  constructor(readonly device: TranscriptDevice = noDevice) {}

  /** Drops a session that was deleted or can no longer be opened, here and on the device. */
  forget(id: string) {
    this.entries.delete(id)
    void this.device.forgetTranscript(id)
  }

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
  /**
   * Whether this session's transcript may be kept on the device, asked of the server's current answer.
   * Left out, nothing is read from or written to the device.
   */
  keep?: (detail: D) => boolean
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

/** The server refused the session: it was deleted, or this reader lost access to it. */
function sessionGone(error: unknown) {
  const status = (error as { status?: unknown } | null)?.status
  return status === 403 || status === 404 || status === 410
}

function latestServerSeq(detail: unknown) {
  const seq = (detail as { session?: { latestEventSeq?: unknown } }).session?.latestEventSeq
  return typeof seq === "number" ? seq : undefined
}

/**
 * Loads a session transcript (from the cache plus a metadata-only request when
 * possible), then streams only events after the last one received. Closing
 * puts the transcript back in the cache for the next visit.
 *
 * After a reload the cache is empty, so a copy kept on the device stands in for
 * it. A tab can be away for days, so the rule is stricter: nothing of the copy
 * is shown until the metadata request has answered with the current session,
 * runs and approvals, and the stream has replayed every event the server had
 * by then. A copy too far behind, or one the stream does not complete in time,
 * gives way to the full download.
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
  const keep = options.keep
  let restored = false
  let stopCatchUp: (() => void) | undefined
  // Replays the events after the copy up to `latest`, the last one the server's answer accounts for.
  // They are history, like the events of a full download, so they are not reported as live events.
  const catchUp = (events: SessionEvent[], latest: number) => new Promise<boolean>(resolve => {
    let settled = false
    let unsubscribe: (() => void) | undefined
    const finish = (complete: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      stopCatchUp = undefined
      unsubscribe?.()
      resolve(complete)
    }
    const timer = setTimeout(() => finish(false), CATCH_UP_DEADLINE_MS)
    stopCatchUp = () => finish(false)
    unsubscribe = options.subscribe(id, transcriptCursor(events), evt => {
      // Anything newer belongs to the live stream, which starts after this one and reports each event.
      if (settled || evt.seq > latest || !appendSessionEvent(events, evt)) return
      if (evt.seq === latest) finish(true)
    }, state => {
      if (state === "closed") finish(false)
    })
    if (settled) unsubscribe()
  })
  const restore = async (keep: (detail: D) => boolean): Promise<D> => {
    const [state, events] = await Promise.all([options.getSession(id, true), cache.device.readTranscript(id)])
    // The device was only slow to answer. The transcript downloads this once and the copy stays for next time.
    if (events === "slow") return options.getSession(id, false)
    const latest = latestServerSeq(state)
    // A copy that cannot be read, or that runs past the server's own log, is not this session's history.
    if (!events || !keep(state) || (latest !== undefined && transcriptCursor(events) > latest)) {
      void cache.device.removeTranscript(id)
      return options.getSession(id, false)
    }
    if (latest !== undefined && latest > transcriptCursor(events) && !closed) {
      const complete = latest - transcriptCursor(events) <= MAX_CATCH_UP_EVENTS && await catchUp(events, latest)
      if (!complete && !closed) return options.getSession(id, false)
    }
    restored = true
    return { ...state, events }
  }
  const loadRevision = ++revision.issued.current
  const load: Promise<D> = options.initial
    ? Promise.resolve(options.initial)
    : remembered
    ? options.getSession(id, true).then(state => ({ ...state, events: remembered }))
    : keep && cache.device.hasTranscript(id)
    ? restore(keep)
    : options.getSession(id, false)
  void load.then(detail => {
    const kept = keep?.(detail) ?? false
    if (keep && !kept) void cache.device.forgetTranscript(id)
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
    } else if (!remembered && !restored && options.onMissingRuns) {
      const loadedRunIds = new Set(detail.runs.map(run => run.id))
      if (detail.events.some(event => event.kind === "user_message" && event.runId && !loadedRunIds.has(event.runId))) {
        options.onMissingRuns()
      }
    }
    transcript = detail.events
    const save = () => {
      if (kept) cache.device.saveTranscript(id, detail.events)
    }
    save()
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
          save()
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
    if (sessionGone(error)) {
      transcript = undefined
      cache.forget(id)
    }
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
      stopCatchUp?.()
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

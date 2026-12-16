/** Inputs the composer needs to decide whether to accept a submission and which controls to show. */
export interface ComposerFlags {
  /** A turn is active for this session, or a run is queued behind one. */
  running: boolean
  /** A header or composer action (stop, pause, switch agent) is in flight. */
  busy: boolean
  /** A submission is already in flight. */
  submitting: boolean
  /** The sandbox is checkpointing. */
  checkpointing: boolean
  /**
   * Whether the server queues follow-up turns durably behind the active run.
   * True: follow-ups queue in FIFO order. False: the server reported it cannot
   * queue (no durable execution) and refuses a concurrent turn with 409, so the
   * composer must not submit while one is running. Undefined: unknown — the
   * catalog has not loaded, failed to load, or an older server omits the
   * capability; the composer submits and lets the server decide, surfacing its
   * refusal message rather than silently dropping the follow-up.
   */
  queuesFollowUps?: boolean
}

export const composerBlocked = ({ busy, submitting, checkpointing }: ComposerFlags) =>
  busy || submitting || checkpointing

/**
 * Whether a submission (Enter, Send, or Run in background) should be accepted.
 * A server with durable queuing applies follow-ups sent during a turn in FIFO
 * order, so a running turn must not refuse them; only a server that reported it
 * cannot queue blocks the foreground path. A bot background run is delegated to
 * a separate session, so it never competes with the running turn.
 */
export function acceptsSubmission(text: string, flags: ComposerFlags, background = false): boolean {
  if (!text.trim() || composerBlocked(flags)) return false
  return !flags.running || flags.queuesFollowUps !== false || background
}

const queueRefusalMessage =
  "This server runs one turn at a time. Stop the task or wait for it to finish, then send your message."

/**
 * A user-visible reason when submit() must refuse a non-empty prompt, so the
 * keyboard path never drops a follow-up silently. Null when the submission is
 * accepted or the refusal is already evident in the UI (empty prompt, or an
 * in-flight action the spinner reports).
 */
export function submissionRefusal(text: string, flags: ComposerFlags, background = false): string | null {
  if (acceptsSubmission(text, flags, background)) return null
  if (text.trim() && !composerBlocked(flags) && flags.running && flags.queuesFollowUps === false)
    return queueRefusalMessage
  return null
}

/**
 * Whether a refusal surfaced by submissionRefusal still applies. The refusal
 * reports a standing condition — a turn running (or queued) on a server that
 * explicitly cannot queue follow-ups — not a failed action, so it must expire
 * the moment that condition lapses: the turn ended, or the server no longer
 * reports it cannot queue. Errors from failed submissions or actions report
 * past events and must not expire this way.
 */
export const submissionRefusalStands = ({ running, queuesFollowUps }: ComposerFlags) =>
  running && queuesFollowUps === false

/** A refusal surfaced by submissionRefusal, pinned once the blocking run is known. */
export interface QueueRefusal {
  message: string
  /** The active or queued run the refusal described, or null while its id is pending. */
  runId: string | null
}

export function reconcileQueueRefusal(
  refusal: QueueRefusal | null,
  activeRunId: string | null | undefined,
  flags: ComposerFlags,
): QueueRefusal | null {
  if (!refusal || !submissionRefusalStands(flags)) return null
  if (!refusal.runId) return activeRunId ? { ...refusal, runId: activeRunId } : refusal
  return refusal.runId === activeRunId ? refusal : null
}

/** The run fields the composer needs to identify the active or queued run. */
export interface RunIdentity {
  id: string
  sessionId: string
  status: string
  finishedAt: string | null
}

/**
 * The run a queue refusal is issued against: the same run the server would
 * target for an interrupt — among this session's unfinished runs, a running or
 * waiting_approval run outranks a queued one. Null when the session is unknown,
 * no such run exists, or the run carries no id, so a refusal is never pinned to
 * a missing identity.
 */
export function activeOrQueuedRunId(runs: readonly RunIdentity[], sessionId: string | null | undefined): string | null {
  if (!sessionId) return null
  const open = runs.filter(r => r.sessionId === sessionId && !r.finishedAt)
  const target = open.find(r => r.status === "running" || r.status === "waiting_approval")
    ?? open.find(r => r.status === "queued")
  return target?.id ? target.id : null
}

/**
 * Whether a stored queue refusal still describes the composer's current state.
 * The refusal was issued against one specific run, so it shows only while that
 * same, positively identified run is still the active or queued one and the
 * standing condition (submissionRefusalStands) holds. Missing identities never
 * match. This is derived at render rather than cleared by an effect: effects
 * do not run while React.Activity hides the view, and back-to-back turns can
 * swap runs without the standing flags ever lapsing between renders.
 */
export function submissionRefusalVisible(
  refusal: QueueRefusal | null,
  activeRunId: string | null | undefined,
  flags: ComposerFlags,
): boolean {
  return Boolean(refusal?.runId && activeRunId && refusal.runId === activeRunId && submissionRefusalStands(flags))
}

/**
 * A live status hint for the window where a turn is reported running on a
 * server that cannot queue, but the run's identity has not arrived yet, so a
 * refusal cannot be pinned to a run. Derived entirely from current state —
 * nothing is stored, so nothing can outlive the turn: it vanishes the moment a
 * run id arrives (the pinned refusal takes over), the draft empties, an
 * in-flight action's spinner explains the hold, or the turn stops blocking
 * submissions. It keeps Enter from being refused silently in that window and
 * is a status, not an action or submission error.
 */
export function queueRefusalHint(text: string, activeRunId: string | null | undefined, flags: ComposerFlags): string | null {
  if (activeRunId || !text.trim() || composerBlocked(flags) || !submissionRefusalStands(flags)) return null
  return queueRefusalMessage
}

/**
 * Unless the server reported it cannot queue, Send stays available while a turn
 * runs and Stop appears alongside it. When it cannot, Stop takes Send's place
 * until the turn finishes.
 */
export function composerControls(text: string, flags: ComposerFlags) {
  return {
    stop: { visible: flags.running, disabled: flags.busy },
    send: {
      visible: !flags.running || flags.queuesFollowUps !== false,
      disabled: !acceptsSubmission(text, flags),
    },
  }
}

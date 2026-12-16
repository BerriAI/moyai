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

/**
 * A user-visible reason when submit() must refuse a non-empty prompt, so the
 * keyboard path never drops a follow-up silently. Null when the submission is
 * accepted or the refusal is already evident in the UI (empty prompt, or an
 * in-flight action the spinner reports).
 */
export function submissionRefusal(text: string, flags: ComposerFlags, background = false): string | null {
  if (acceptsSubmission(text, flags, background)) return null
  if (text.trim() && !composerBlocked(flags) && flags.running && flags.queuesFollowUps === false)
    return "This server runs one turn at a time. Stop the task or wait for it to finish, then send your message."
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

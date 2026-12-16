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
   * The server queues follow-up turns durably behind the active run. Servers
   * without durable execution (and older servers that do not report the
   * capability) refuse a concurrent turn with 409, so the composer must not
   * submit while one is running.
   */
  queuesFollowUps: boolean
}

export const composerBlocked = ({ busy, submitting, checkpointing }: ComposerFlags) =>
  busy || submitting || checkpointing

/**
 * Whether a submission (Enter, Send, or Run in background) should be accepted.
 * A server with durable queuing applies follow-ups sent during a turn in FIFO
 * order, so a running turn must not refuse them. A bot background run is
 * delegated to a separate session, so it never competes with the running turn.
 */
export function acceptsSubmission(text: string, flags: ComposerFlags, background = false): boolean {
  if (!text.trim() || composerBlocked(flags)) return false
  return !flags.running || flags.queuesFollowUps || background
}

/**
 * With durable queuing, Send stays available while a turn runs and Stop appears
 * alongside it. Without it, Stop takes Send's place until the turn finishes.
 */
export function composerControls(text: string, flags: ComposerFlags) {
  return {
    stop: { visible: flags.running, disabled: flags.busy },
    send: {
      visible: !flags.running || flags.queuesFollowUps,
      disabled: !acceptsSubmission(text, flags),
    },
  }
}

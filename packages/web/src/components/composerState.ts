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
}

export const composerBlocked = ({ busy, submitting, checkpointing }: ComposerFlags) =>
  busy || submitting || checkpointing

/**
 * Whether a submission (Enter, Send, or Run in background) should be accepted.
 * The server queues follow-ups sent during a turn in FIFO order, so a running
 * turn must not refuse them.
 */
export function acceptsSubmission(text: string, flags: ComposerFlags): boolean {
  return Boolean(text.trim()) && !composerBlocked(flags)
}

/** Send stays available while a turn runs; Stop appears alongside it instead of replacing it. */
export function composerControls(text: string, flags: ComposerFlags) {
  return {
    stop: { visible: flags.running, disabled: flags.busy },
    send: { visible: true, disabled: !acceptsSubmission(text, flags) },
  }
}

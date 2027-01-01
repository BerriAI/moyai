/** The browser calls pacing needs. Tests pass their own. */
export interface PacingClock {
  now: () => number
  requestFrame: (callback: () => void) => number
  cancelFrame: (handle: number) => void
  setTimeout: (callback: () => void, delay: number) => number
  clearTimeout: (handle: number) => void
  /** Runs the callback once the work already waiting for the main thread is done. */
  afterWork: (callback: () => void) => void
}

/** The longest a draw waits for the one before it, so one slow draw cannot hold the stream back for long. */
const LONGEST_WAIT = 250

const browser: PacingClock = {
  now: () => performance.now(),
  requestFrame: callback => requestAnimationFrame(callback),
  cancelFrame: handle => cancelAnimationFrame(handle),
  setTimeout: (callback, delay) => window.setTimeout(callback, delay),
  clearTimeout: handle => window.clearTimeout(handle),
  // A message is delivered after the render React queued the same way, and after the frame it was posted in is painted.
  afterWork: callback => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => { channel.port1.close(); callback() }
    channel.port2.postMessage(null)
  },
}

/**
 * Animation frames for drawing a live transcript, spaced by what the last draw cost: a draw is followed by at
 * least as much time for everything else, so a long reply on a slow phone leaves half of the main thread to
 * touches and typing. A draw much quicker than a frame is still followed by the next frame, as before.
 */
export function pacedFrames(clock: PacingClock = browser) {
  /** When the next draw may start. */
  let free = 0
  /** A draw is being timed, so one sharing its frames is not timed as well. */
  let timing = false
  let handles = 0
  const waiting = new Map<number, () => void>()

  function timed(started: number) {
    timing = true
    // The render a draw sets off runs first, then the next frame lays it out and paints it. The idle time
    // between the two is not the draw's.
    clock.afterWork(() => {
      const rendered = clock.now() - started
      free = Math.max(free, clock.now() + Math.min(rendered, LONGEST_WAIT))
      clock.requestFrame(() => {
        const painting = clock.now()
        clock.afterWork(() => {
          const ended = clock.now()
          free = Math.max(free, ended + Math.min(rendered + ended - painting, LONGEST_WAIT))
          timing = false
        })
      })
    })
  }

  return {
    request(callback: () => void): number {
      const handle = ++handles
      const begin = () => {
        // Asked again when the wait is over: painting the last draw may have earned a longer one meanwhile.
        const wait = free - clock.now()
        if (wait > 0) {
          const timer = clock.setTimeout(begin, wait)
          waiting.set(handle, () => clock.clearTimeout(timer))
          return
        }
        const frame = clock.requestFrame(() => {
          // A draw asked for before the last one's cost was known only learns of its pause here.
          if (free > clock.now()) return begin()
          waiting.delete(handle)
          const started = clock.now()
          callback()
          if (!timing) timed(started)
        })
        waiting.set(handle, () => clock.cancelFrame(frame))
      }
      begin()
      return handle
    },
    cancel(handle: number) {
      waiting.get(handle)?.()
      waiting.delete(handle)
    },
  }
}

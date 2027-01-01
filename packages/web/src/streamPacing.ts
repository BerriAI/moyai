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
  /** A draw is being timed. Requests wait for it, then for the pause it earns. */
  let timing = false
  let handles = 0
  const held = new Map<number, () => void>()
  const waiting = new Map<number, () => void>()

  function timed(started: number) {
    timing = true
    // The render a draw sets off runs first, then the next frame lays it out and paints it. The idle time
    // between the two is not the draw's.
    clock.afterWork(() => {
      const rendered = clock.now() - started
      clock.requestFrame(() => {
        const painting = clock.now()
        clock.afterWork(() => {
          const ended = clock.now()
          free = ended + Math.min(rendered + ended - painting, LONGEST_WAIT)
          timing = false
          const ready = [...held.values()]
          held.clear()
          for (const begin of ready) begin()
        })
      })
    })
  }

  return {
    request(callback: () => void): number {
      const handle = ++handles
      const frame = () => {
        const id = clock.requestFrame(() => {
          waiting.delete(handle)
          const started = clock.now()
          callback()
          // Draws that share a frame are timed as the one piece of work they are.
          if (!timing) timed(started)
        })
        waiting.set(handle, () => clock.cancelFrame(id))
      }
      const begin = () => {
        const wait = free - clock.now()
        if (wait <= 0) return frame()
        const timer = clock.setTimeout(frame, wait)
        waiting.set(handle, () => clock.clearTimeout(timer))
      }
      if (timing) held.set(handle, begin)
      else begin()
      return handle
    },
    cancel(handle: number) {
      held.delete(handle)
      waiting.get(handle)?.()
      waiting.delete(handle)
    },
  }
}

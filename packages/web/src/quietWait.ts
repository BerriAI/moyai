/** Waiting shows nothing for this long, so a fast answer never flashes an indicator. */
export const QUIET_MS = 200
/** Once shown, an indicator stays at least this long. */
export const SHOWN_MS = 300

interface Clock {
  now: () => number
  after: (ms: number, run: () => void) => unknown
  cancel: (timer: unknown) => void
}

const browserClock: Clock = {
  now: () => Date.now(),
  after: (ms, run) => setTimeout(run, ms),
  cancel: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
}

/**
 * Turns "is something in flight" into "should an indicator be on screen", following the design rule that
 * waiting is quiet, then clear. Call `set` whenever the work starts or ends and `stop` when nobody is looking.
 */
export function createQuietWait(show: (shown: boolean) => void, clock: Clock = browserClock) {
  let timer: unknown
  let shownAt: number | undefined
  const hide = () => {
    shownAt = undefined
    show(false)
  }
  return {
    set(busy: boolean) {
      clock.cancel(timer)
      if (busy) {
        if (shownAt === undefined) timer = clock.after(QUIET_MS, () => {
          shownAt = clock.now()
          show(true)
        })
      } else if (shownAt !== undefined) {
        const left = SHOWN_MS - (clock.now() - shownAt)
        if (left <= 0) hide()
        else timer = clock.after(left, hide)
      }
    },
    stop() {
      clock.cancel(timer)
    },
  }
}

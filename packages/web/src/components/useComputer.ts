import { useCallback, useEffect, useRef, useState } from "react"
import type { ComputerAction, ComputerState, Session } from "@moyai/shared"
import { api } from "../v2-api"

/**
 * Core polling loop extracted for testability.
 * `schedule(fn, ms)` is called instead of window.setTimeout so tests can
 * drive the loop manually without real timers.
 * Returns a dispose function that prevents further scheduling.
 *
 * sync return values:
 *   true  — success: reset delay to 1500ms (watch) or stop (idle)
 *   false — real failure: apply exponential backoff
 *   null  — skip (action in progress, stale generation): reschedule at the
 *           current delay without counting it as a failure or resetting it
 */
export function createComputerPoller(
  sync: () => Promise<boolean | null>,
  watch: boolean,
  schedule: (fn: () => void, ms: number) => void,
): () => void {
  let disposed = false
  let delay = 1500
  const read = async () => {
    const ok = await sync()
    if (disposed) return
    if (ok === null) {
      // Skip: neither a failure nor a success. Reschedule at the current
      // cadence so the next real result lands promptly.
      schedule(read, delay)
      return
    }
    if (!watch && ok) return  // idle success: stop polling
    if (watch) {
      // In watch mode update delay before scheduling so the reschedule
      // immediately reflects the new rate.
      delay = ok ? 1500 : Math.min(delay * 2, 30000)
      schedule(read, delay)
    } else {
      // Idle failure: preserve original order — schedule at current delay,
      // then back off so the next iteration waits longer.
      schedule(read, delay)
      delay = Math.min(delay * 2, 30000)
    }
  }
  void read()
  return () => { disposed = true }
}

/**
 * Wraps the underlying sync callback so createComputerPoller can distinguish
 * three outcomes instead of the two that sync() itself signals:
 *
 *   true  — real success (generation stable, no pending action)
 *   false — real failure (network/server error, generation stable)
 *   null  — skip: either an action is in-flight (pending.current) or the
 *           session binding changed while the request was awaited (stale
 *           generation).  Skip results leave the current backoff unchanged.
 *
 * sync() increments generation.current exactly once per non-early-exit call,
 * so snap + 1 is the only value consistent with an uninterrupted read.
 */
export function createPollSync(
  pending: { current: boolean },
  generation: { current: number },
  sync: () => Promise<boolean>,
): () => Promise<boolean | null> {
  return async () => {
    if (pending.current) return null
    const snap = generation.current
    const ok = await sync()
    if (generation.current !== snap + 1) return null
    return ok
  }
}

/**
 * Auto-open the Computer panel only when the agent starts the display during
 * an active turn. A display left running from an earlier turn must not reopen
 * the panel when the session loads or the user sends another prompt.
 * `previous` is undefined until this view has observed the display once.
 */
export function displayStarted(previous: boolean | undefined, running: boolean, active: boolean): boolean {
  return active && running && previous === false
}

/**
 * What the view has seen of the display for the current session binding.
 * `stale` is the previous binding's state, ignored until a fresh poll lands.
 * `started` holds a mid-turn start seen while computer use was unsupported,
 * so the panel still opens once the harness catalog confirms support.
 */
export type DisplayObservation = { running?: boolean; stale?: ComputerState; started?: boolean }

/** Fold one render's display state into the observation and decide whether to auto-open. */
export function observeDisplay(
  observed: DisplayObservation,
  state: ComputerState | undefined,
  supported: boolean,
  active: boolean,
): { observed: DisplayObservation; open: boolean } {
  if (state === undefined || state === observed.stale) return { observed, open: false }
  const started = displayStarted(observed.running, state.running, active) ||
    (!!observed.started && state.running && active)
  if (!supported) return { observed: { running: state.running, started }, open: false }
  return { observed: { running: state.running }, open: started }
}

/**
 * A poll that finds nothing new keeps the state it already had. A running session is polled every 1.5 seconds,
 * and a new object each time would draw the whole session view again with nothing to show for it.
 */
export function latestComputerState(previous: ComputerState | undefined, next: ComputerState): ComputerState {
  return previous && JSON.stringify(previous) === JSON.stringify(next) ? previous : next
}

// Polling is read-only. A regular coding turn must never start a display.
// `supported` gates the interactive desktop (panel, control, auto-open); state
// polling stays on for every session so saved captures remain reachable even
// when the current harness has no computer-use tools.
export function useComputer(session: Session | null, supported = true) {
  const id = session?.sandboxId ? session.id : undefined
  const active = session?.status === "running" || session?.status === "waiting_approval"
  const [state, setState] = useState<ComputerState>()
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const generation = useRef(0)
  const pending = useRef(false)
  const observed = useRef<DisplayObservation>({})
  // React.Activity re-runs effects when the sessions tab is shown again. Only
  // a real binding change may reset the panel, or an open panel would close.
  const binding = useRef<string>(undefined)

  const sync = useCallback(async (action?: ComputerAction) => {
    // A second click, keyboard shortcut or socket refresh can arrive before React renders.
    if (!id || pending.current) return false
    if (action?.action === "paste" && action.text.length > 20000) {
      setError("Paste up to 20,000 characters at a time.")
      return false
    }
    const current = ++generation.current
    if (action) {
      pending.current = true
      setBusy(true)
      setError("")
    }
    try {
      const next = await api.computer(id, action)
      if (current !== generation.current) return false
      setState(previous => latestComputerState(previous, next))
      return true
    } catch (e) {
      if (action && current === generation.current) {
        setError(e instanceof Error ? e.message : "Could not reach the computer.")
      }
      return false
    } finally {
      if (action && current === generation.current) {
        pending.current = false
        setBusy(false)
      }
    }
  }, [id])

  useEffect(() => {
    const key = `${id ?? ""}:${session?.writerEpoch ?? ""}`
    if (binding.current !== key) {
      binding.current = key
      setOpen(false)
      setExpanded(false)
      setState(undefined)
      observed.current = { stale: state }
    }
    pending.current = false
    setBusy(false)
    setError("")
    return () => { generation.current++ }
  }, [id, session?.writerEpoch])

  // Closing the panel can race the control socket's disconnect. Keep checking
  // until the runner confirms release, including changes made in another tab.
  const watch = active || open || !!state?.controlled || !!state?.recording || !!state?.request
  useEffect(() => {
    if (!id) return
    let timer: number
    const dispose = createComputerPoller(
      createPollSync(pending, generation, sync),
      watch,
      (fn, ms) => { timer = window.setTimeout(fn, ms) },
    )
    return () => {
      dispose()
      window.clearTimeout(timer)
    }
  }, [sync, id, session?.writerEpoch, watch])

  // A successful poll alone does not mean a failed action took effect.
  useEffect(() => {
    setError("")
  }, [state?.running, state?.controlled, state?.request?.id, state?.recording, state?.media?.at(-1)?.id])

  useEffect(() => {
    if (!supported) {
      setOpen(false)
      setExpanded(false)
    }
    // The first poll of a binding only sets the baseline, so a display that was
    // already running when the session loaded is not treated as a new start.
    const next = observeDisplay(observed.current, state, supported, active)
    observed.current = next.observed
    if (next.open && window.innerWidth > 1000) setOpen(true)
  }, [supported, state, active])

  useEffect(() => {
    if (supported && state?.request) setOpen(true)
  }, [supported, state?.request?.id])

  function show(value: boolean) {
    if (value && !supported) return
    setOpen(value)
    setExpanded(false)
    setError("")
    if (value && !state?.running) void sync({ action: "open" })
  }

  return { state, supported, open: supported && !!id && open, show, expanded, setExpanded, sync, error, busy }
}

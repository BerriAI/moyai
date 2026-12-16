import { useCallback, useEffect, useRef, useState } from "react"
import type { ComputerAction, ComputerState, Session } from "@moyai/shared"
import { api } from "../v2-api"

/**
 * Core polling loop extracted for testability.
 * `schedule(fn, ms)` is called instead of window.setTimeout so tests can
 * drive the loop manually without real timers.
 * Returns a dispose function that prevents further scheduling.
 */
export function createComputerPoller(
  sync: () => Promise<boolean>,
  watch: boolean,
  schedule: (fn: () => void, ms: number) => void,
): () => void {
  let disposed = false
  let delay = 1500
  const read = async () => {
    const ok = await sync()
    if (disposed || (!watch && ok)) return
    if (ok) {
      delay = 1500
    } else {
      delay = Math.min(delay * 2, 30000)
    }
    schedule(read, delay)
  }
  void read()
  return () => { disposed = true }
}

// Polling is read-only. A regular coding turn must never start a display.
export function useComputer(session: Session | null) {
  const id = session?.sandboxId ? session.id : undefined
  const active = session?.status === "running" || session?.status === "waiting_approval"
  const [state, setState] = useState<ComputerState>()
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const generation = useRef(0)
  const pending = useRef(false)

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
      setState(next)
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
    setOpen(false)
    setExpanded(false)
    setState(undefined)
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
    const dispose = createComputerPoller(sync, watch, (fn, ms) => { timer = window.setTimeout(fn, ms) })
    return () => {
      dispose()
      window.clearTimeout(timer)
    }
  }, [sync, id, session?.writerEpoch, watch])

  // A successful poll alone does not mean a failed action took effect.
  useEffect(() => {
    setError("")
  }, [state?.running, state?.controlled, state?.request?.id, state?.recording, state?.media.at(-1)?.id])

  useEffect(() => {
    if (state?.running && active && window.innerWidth > 1000) setOpen(true)
  }, [state?.running, active])

  useEffect(() => {
    if (state?.request) setOpen(true)
  }, [state?.request?.id])

  function show(value: boolean) {
    setOpen(value)
    setExpanded(false)
    setError("")
    if (value && !state?.running) void sync({ action: "open" })
  }

  return { state, open: !!id && open, show, expanded, setExpanded, sync, error, busy }
}

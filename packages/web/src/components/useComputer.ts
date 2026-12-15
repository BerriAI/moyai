import { useCallback, useEffect, useRef, useState } from "react"
import type { ComputerAction, ComputerState, Session } from "@moyai/shared"
import { api } from "../v2-api"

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

  const sync = useCallback(async (action?: ComputerAction) => {
    if (!id) return
    if (action?.action === "paste" && action.text.length > 20000) {
      setError("Paste up to 20,000 characters at a time.")
      return
    }
    const current = ++generation.current
    if (action) {
      setBusy(true)
      setError("")
    }
    try {
      const next = await api.computer(id, action)
      if (current === generation.current) setState(next)
      return true
    } catch (e) {
      if (action && current === generation.current) {
        setError(e instanceof Error ? e.message : "Could not reach the computer.")
      }
    } finally {
      if (action) setBusy(false)
    }
  }, [id])

  useEffect(() => {
    setOpen(false)
    setExpanded(false)
    setState(undefined)
    setError("")
    return () => { generation.current++ }
  }, [id, session?.writerEpoch])

  // Closing the panel can race the control socket's disconnect. Keep checking
  // until the runner confirms release, including changes made in another tab.
  const watch = active || open || !!state?.controlled || !!state?.recording
  useEffect(() => {
    if (!id || busy) return
    let disposed = false
    let timer: number
    let delay = 1500
    const read = async () => {
      const ok = await sync()
      if (disposed || (!watch && ok)) return
      timer = window.setTimeout(read, delay)
      if (!watch) delay = Math.min(delay * 2, 30000)
    }
    void read()
    return () => {
      disposed = true
      window.clearTimeout(timer)
    }
  }, [sync, id, session?.writerEpoch, busy, watch])

  useEffect(() => {
    if (state?.running && active && window.innerWidth > 1000) setOpen(true)
  }, [state?.running])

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

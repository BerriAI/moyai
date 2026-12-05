import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { ApiError, csrfToken } from "../api"
import { pollVisible } from "../polling"

export const message = (error: unknown) => error instanceof Error ? error.message : "The request could not be completed."

/** Cancel on navigation; confirmed permission loss clears protected content. */
export function useBotRead<T>(
  key: string, read: (signal: AbortSignal) => Promise<T>,
  { clearOnError = false, pollMs = 15000, poll = true }: { clearOnError?: boolean; pollMs?: number; poll?: boolean } = {},
) {
  const loader = useRef(read)
  loader.current = read
  const cancel = useRef<(() => void) | undefined>(undefined)
  const [version, setVersion] = useState(0)
  const [state, setState] = useState<{ key: string; data?: T; error?: string; status?: number }>({ key })
  useEffect(() => {
    const auth = csrfToken()
    const load = async (signal: AbortSignal) => {
      const data = await loader.current(signal)
      if (!signal.aborted && auth === csrfToken()) setState({ key, data })
    }
    const failed = (error: unknown) => {
      if (auth === csrfToken()) setState(previous => ({
        key,
        data: clearOnError || (error instanceof ApiError && [401, 403, 404].includes(error.status))
          ? undefined : previous.key === key ? previous.data : undefined,
        error: message(error),
        status: error instanceof ApiError ? error.status : undefined,
      }))
    }
    const controller = new AbortController()
    const stop = poll ? pollVisible(load, () => pollMs, failed) : () => controller.abort()
    if (!poll) void load(controller.signal).catch(error => { if (!controller.signal.aborted) failed(error) })
    cancel.current = stop
    return () => { stop(); if (cancel.current === stop) cancel.current = undefined }
  }, [key, version, clearOnError, pollMs, poll])
  const invalidate = () => {
    // The poller's cleanup aborts in-flight reads even when clear keeps the same key.
    cancel.current?.()
    cancel.current = undefined
  }
  return {
    data: state.key === key ? state.data : undefined,
    error: state.key === key ? state.error : undefined,
    status: state.key === key ? state.status : undefined,
    refresh: () => { invalidate(); setVersion(value => value + 1) },
    clear: () => {
      invalidate()
      setState({ key, error: "Your access changed. Refresh to check your permissions.", status: 403 })
    },
  }
}

export function useBotWrite(onAccessLost?: () => void, onConflict?: () => void) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("")
  const live = useRef(true), pending = useRef(false)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  async function run<T>(write: () => Promise<T>, done: (value: T) => void) {
    if (pending.current) return
    const auth = csrfToken()
    pending.current = true; setBusy(true); setError("")
    try {
      const result = await write()
      if (live.current && csrfToken() === auth) done(result)
    } catch (reason) {
      if (live.current && csrfToken() === auth) {
        setError(message(reason))
        if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) onAccessLost?.()
        if (reason instanceof ApiError && reason.status === 409) onConflict?.()
      }
    } finally {
      pending.current = false
      if (live.current && csrfToken() === auth) setBusy(false)
    }
  }
  return { busy, error, run }
}

export function ReadState({ error, retry }: { error?: string; retry: () => void }) {
  return <div className="bot-empty" role={error ? "alert" : "status"}>
    <p>{error || "Loading bots…"}</p>
    {error && <Button type="button" variant="outline" onClick={retry}>Try again</Button>}
  </div>
}

export function ReadNotice({ error, retry }: { error?: string; retry: () => void }) {
  return error ? <p className="bot-read-notice" role="alert">{error} <Button type="button" variant="outline" size="sm" onClick={retry}>Retry</Button></p> : null
}


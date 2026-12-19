import React from "react"
import { errorMessage } from "./ManagementUI"

const cache = new Map<string, unknown>()

/**
 * Stale-while-revalidate: remounts render the last result for the key
 * instantly and refetch in the background, so revisiting a tab never
 * flashes a loading state. `update` applies an optimistic change to the
 * cached result; it is a no-op until the first fetch resolves.
 */
export function useStaleQuery<T>(key: string, fetch: () => Promise<T>) {
  const [data, setData] = React.useState(() => cache.get(key) as T | undefined)
  const [error, setError] = React.useState("")
  const fetchRef = React.useRef(fetch)
  fetchRef.current = fetch
  const [revision, refresh] = React.useReducer((count: number) => count + 1, 0)
  React.useEffect(() => {
    let active = true
    setData(cache.get(key) as T | undefined)
    void fetchRef.current().then(result => {
      cache.set(key, result)
      if (active) { setData(result); setError("") }
    }).catch(cause => { if (active) setError(errorMessage(cause)) })
    return () => { active = false }
  }, [key, revision])
  const update = React.useCallback((mutate: (previous: T) => T) => {
    if (!cache.has(key)) return
    const next = mutate(cache.get(key) as T)
    cache.set(key, next)
    setData(next)
  }, [key])
  return { data, error, refresh, update }
}

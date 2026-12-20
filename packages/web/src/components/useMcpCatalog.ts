import React from "react"
import { errorMessage } from "./ManagementUI"

export function useMcpCatalog<Id, T>(list: (signal: AbortSignal, id: Id) => Promise<T>, id: Id, open = true) {
  const [data, setData] = React.useState<T>()
  const [error, setError] = React.useState("")
  const [retry, refresh] = React.useReducer(n => n + 1, 0)
  React.useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const { signal } = controller
    setData(undefined)
    setError("")
    void list(signal, id)
      .then(result => { if (!signal.aborted) setData(result) })
      .catch(cause => { if (!signal.aborted) setError(errorMessage(cause)) })
    return () => controller.abort()
  }, [list, id, open, retry])
  return { data, error, refresh }
}

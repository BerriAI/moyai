import React from "react"
import type { McpOperation, SkillOperation } from "@moyai/shared"

type Action = { group: "discover" } | { group: "skills"; operation: SkillOperation } | { group: "mcp"; operation: McpOperation }
type Catalog = { skills: string[]; mcp: string[] }

export async function gatewayAction<T>(body: Action, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/management", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal,
  })
  if (!response.ok) {
    const errors: Record<number, string> = {
      400: "Check the fields and file format, then try again.",
      401: "Check your gateway connection and sign in again.",
      403: "Your gateway account cannot perform this action.",
      409: "This item changed. Refresh before trying again.",
      413: "The file is too large. Choose a ZIP up to 10 MB.",
      422: "Check the supplied fields and file contents.",
    }
    // The server only sends a detail that is safe to show.
    const detail = response.status === 400 ? (await response.json().catch(() => undefined))?.detail : undefined
    throw new Error((typeof detail === "string" && detail) || errors[response.status] || "Couldn’t confirm the result. Refresh before trying again.")
  }
  if (response.headers.get("content-type")?.includes("application/zip")) {
    const link = document.createElement("a")
    link.href = URL.createObjectURL(await response.blob())
    link.download = "skill.zip"
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    return undefined as T
  }
  return response.json()
}

export function useGatewayActions() {
  const [catalog, setCatalog] = React.useState<Catalog>()
  React.useEffect(() => {
    const controller = new AbortController()
    void gatewayAction<Catalog>({ group: "discover" }, controller.signal)
      .then(setCatalog).catch(() => { /* Preserve existing read-only integrations. */ })
    return () => controller.abort()
  }, [])
  return catalog
}

export function useGatewayTask() {
  const running = React.useRef(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  async function run(task: () => Promise<void>) {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError("")
    try { await task() }
    catch (e) { setError(e instanceof Error ? e.message : "Something went wrong. Try again.") }
    finally { running.current = false; setBusy(false) }
  }
  return { busy, error, run, clearError: () => setError("") }
}

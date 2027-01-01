import { MCP_CONSENT_PATH, McpAuthorizationRequest } from "@moyai/shared"

const KEY = "moyai:mcp-consent"
const REQUEST_MS = 10 * 60_000
type RequestStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">
export interface PendingMcpRequest { request: McpAuthorizationRequest | null; expires: number }

function defaultStorage(): RequestStorage | null {
  try { return window.sessionStorage } catch { return null }
}

/** An MCP client's sign-in stays in this tab through the identity provider redirect, until it is decided or expires. */
export function readMcpRequest(
  page: Pick<Location, "pathname" | "search">, storage = defaultStorage(), now = Date.now(),
): PendingMcpRequest | null {
  if (page.pathname === MCP_CONSENT_PATH) {
    const parsed = McpAuthorizationRequest.safeParse(Object.fromEntries(new URLSearchParams(page.search)))
    const pending = { request: parsed.success ? parsed.data : null, expires: now + REQUEST_MS }
    try { storage?.setItem(KEY, JSON.stringify(pending)) } catch { /* Storage is optional. */ }
    return pending
  }
  try {
    const saved = JSON.parse(storage?.getItem(KEY) ?? "null") as { request: unknown; expires: number } | null
    if (saved && saved.expires > now) return { request: McpAuthorizationRequest.parse(saved.request), expires: saved.expires }
  } catch { /* A damaged request opens Moyai as usual. */ }
  clearMcpRequest(storage)
  return null
}

export function clearMcpRequest(storage = defaultStorage()): void {
  try { storage?.removeItem(KEY) } catch { /* Storage is optional. */ }
}

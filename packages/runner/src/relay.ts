import { assertHttpUrl } from "./acp-bridge.js"

// Only the deployment chooses where a runner can send a turn credential.
export function configuredServer(serverUrl = process.env.COMMIT_INTERNAL_URL || process.env.COMMIT_PUBLIC_URL) {
  if (!serverUrl) return
  try {
    const url = assertHttpUrl(serverUrl)
    if (url.search || url.hash) return
    return url.href.replace(/\/+$/, "")
  } catch {
    return undefined
  }
}

export function configuredRelay(serverUrl?: string) {
  const server = configuredServer(serverUrl)
  if (server) return server + "/api/internal/gateway/v1"
}

import { assertHttpUrl } from "./acp-bridge.js"

// Only the deployment chooses this endpoint. A turn cannot redirect its
// Slack credential via the model gateway, the workspace or its environment.
export function slackServer(token?: string) {
  const server = process.env.MOYAI_INTERNAL_URL || process.env.MOYAI_PUBLIC_URL
  if (!server || !token) return
  try {
    const url = assertHttpUrl(server, { allowlist: false })
    if (url.search || url.hash) return
    return { url: url.href.replace(/\/+$/, "") + "/api/internal/slack", token }
  } catch {
    return undefined
  }
}

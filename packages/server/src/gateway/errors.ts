const maxUpstreamErrorBytes = 4096
const MAX_ERROR_MESSAGE_CHARS = 300

export async function gatewayBearerExpiry(response: Response): Promise<"oidc" | "key" | undefined> {
  if (response.status !== 401 || response.headers.has("www-authenticate")) return
  const body = await readGatewayErrorText(response.clone().body)
  try {
    const payload = JSON.parse(body) as { detail?: unknown; error?: { type?: unknown; message?: unknown } } | null
    const message = payload?.error?.type === "expired_key" ? payload.error.message : payload?.detail
    if (message === "Token Expired") return "oidc"
    if (typeof message === "string" && message.startsWith("Authentication Error - Expired Key. Key Expiry time ")) return "key"
  } catch {
    return
  }
}

export async function readGatewayErrorText(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!body) return ""
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < maxUpstreamErrorBytes) {
      const { value, done } = await reader.read()
      if (done || !value) break
      const remaining = maxUpstreamErrorBytes - total
      chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value)
      total += value.byteLength
    }
  } catch {
    // Ignore read errors on upstream error bodies.
  } finally {
    void reader.cancel().catch(() => {})
  }
  return Buffer.concat(chunks).toString("utf8")
}

export function sanitizeGatewayError(raw: string): { type?: string; message?: string } {
  let type: string | undefined
  let message: string | undefined
  const trimmed = raw.trim()
  if (!trimmed) return {}
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    const err = parsed.error
    if (err && typeof err === "object" && !Array.isArray(err)) {
      const rec = err as Record<string, unknown>
      if (typeof rec.type === "string" && /^[a-z0-9_.-]{1,64}$/i.test(rec.type)) type = rec.type
      if (typeof rec.message === "string") message = rec.message
    } else if (typeof err === "string") {
      message = err
    } else if (typeof parsed.message === "string") {
      message = parsed.message
    } else if (typeof parsed.detail === "string") {
      message = parsed.detail
    }
  } catch {
    message = trimmed
  }
  if (!message) return { type }
  const firstLine = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? ""
  const cleaned = firstLine
    .replace(/(Bearer\s+\S+|Basic\s+\S+|sk-[A-Za-z0-9_-]{8,}|(?:"?(?:api[_-]?key|token|secret|password)"?)\s*[=:]\s*(?:"[^"]*"|'[^']*'|\S+))/gi, "[REDACTED]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
  if (!cleaned) return { type }
  return {
    type,
    message: cleaned.length > MAX_ERROR_MESSAGE_CHARS ? `${cleaned.slice(0, MAX_ERROR_MESSAGE_CHARS - 1)}…` : cleaned,
  }
}

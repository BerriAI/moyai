import { setTimeout as delay } from "node:timers/promises"

const codes = /^(?:ECONN(?:RESET|REFUSED|ABORTED)|ETIMEDOUT|EHOSTUNREACH|ENET(?:UNREACH|DOWN|RESET)|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT))$/

export function isNetworkStatus(status: number) {
  return status === 502 || status === 503 || status === 504
}

export class NetworkHttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
  }
}

export function isNetworkError(error: unknown) {
  for (let depth = 0; depth < 5 && error instanceof Error; depth++, error = error.cause) {
    if (error instanceof NetworkHttpError) return isNetworkStatus(error.status)
    if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "NetworkError")) return true
    if ("code" in error && typeof error.code === "string" && codes.test(error.code)) return true
    const firstLine = error.message.slice(0, 256).split(/\r?\n/, 1)[0]
    const message = firstLine.replace(/^(?:[\w.]+: )?(?:Error: )?/, "")
    if (/^net::ERR_(?:CONNECTION_[A-Z_]+|NETWORK_[A-Z_]+|NAME_NOT_RESOLVED|DNS_[A-Z_]+|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|TIMED_OUT)\b/.test(message) ||
      /^(?:fetch failed|failed to (?:fetch|connect)|network error|socket (?:hang up|closed)|connection (?:refused|reset|closed|failed))\b/i.test(message) ||
      codes.test(/^(?:(?:connect|read|write|getaddrinfo) )?([A-Z_]+)\b/.exec(message)?.[1] ?? "")) return true
  }
  return false
}

export async function retryNetworkRead<T>(
  signal: AbortSignal, read: () => Promise<T>, retryable: (error: unknown) => boolean = isNetworkError,
): Promise<T> {
  signal.throwIfAborted()
  try {
    return await read()
  } catch (error) {
    if (!retryable(error) || signal.aborted) throw error
  }
  try {
    await delay(100 + Math.random() * 100, undefined, { signal })
  } catch (error) {
    signal.throwIfAborted()
    throw error
  }
  signal.throwIfAborted()
  return read()
}

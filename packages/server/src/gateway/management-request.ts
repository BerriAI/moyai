export interface ManagementRequest {
  path: string
  method: string
  body?: FormData | string
  file?: "zip" | "csv"
}

export function query(entries: Record<string, string | number | boolean | undefined>) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) params.set(key, String(value))
  }
  return params.size ? "?" + params : ""
}

export function jsonRequest(path: string, method: string, data: unknown): ManagementRequest {
  return { path, method, body: JSON.stringify(data) }
}

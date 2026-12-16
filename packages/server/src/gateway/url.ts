export function stripTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === "/") end--
  return value.slice(0, end)
}

export function loopback(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
}

export function signInEndpoint(value: string, setting: string): string {
  const url = URL.canParse(value) ? new URL(value) : null
  if (!url || !/^https?:\/\//i.test(value)
    || (url.protocol === "http:" && !loopback(url))
    || url.username || url.password || url.href.includes("?") || url.href.includes("#")) {
    throw new Error(`${setting} must be an HTTPS URL or HTTP loopback address without credentials, query or fragment.`)
  }
  return stripTrailingSlashes(url.href)
}

/** A validated gateway root without a trailing slash or `/v1` suffix. */
export function gatewayRoot(value: string, setting: string): string {
  return signInEndpoint(value.trim(), setting).replace(/\/v1$/, "")
}

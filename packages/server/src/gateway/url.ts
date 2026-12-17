export function stripTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === "/") end--
  return value.slice(0, end)
}

export function loopback(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
}

export function endpoint(value: string, setting: string, allowHttp: boolean): string {
  const url = URL.canParse(value) ? new URL(value) : null
  if (!url || !/^https?:\/\//i.test(value)
    || (url.protocol === "http:" && !allowHttp && !loopback(url))
    || url.username || url.password || url.href.includes("?") || url.href.includes("#")) {
    const scheme = allowHttp ? "an HTTP or HTTPS URL" : "an HTTPS URL or HTTP loopback address"
    throw new Error(`${setting} must be ${scheme} without credentials, query or fragment.`)
  }
  return stripTrailingSlashes(url.href)
}

export function signInEndpoint(value: string, setting: string): string {
  return endpoint(value, setting, false)
}

/** A validated gateway root without a trailing slash or `/v1` suffix. */
export function gatewayRoot(value: string, setting: string, { allowHttp = false } = {}): string {
  return endpoint(value.trim(), setting, allowHttp).replace(/\/v1$/, "")
}

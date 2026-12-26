/** Accepts what a person types for their Moyai address. Returns its origin, or null. */
export function serverOrigin(input: string): string | null {
  const text = input.trim()
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`)
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    if (url.username || url.password || !(url.protocol === "https:" || (url.protocol === "http:" && loopback))) return null
    return url.origin
  } catch { return null }
}

export function hasOrigin(url: string, origin: string | undefined): boolean {
  try { return Boolean(origin) && new URL(url).origin === origin } catch { return false }
}

/** The in-app path of a URL on this server, or null when it points anywhere else. */
export function appPath(url: string, origin: string): string | null {
  try {
    const target = new URL(url, origin)
    return target.origin === origin ? target.pathname + target.search + target.hash : null
  } catch { return null }
}

/** Cloudflare Access sends signed-out requests here. */
export function isAccessLogin(url: string): boolean {
  try { return new URL(url).pathname.startsWith("/cdn-cgi/access/login") } catch { return false }
}

/** Connecting an MCP server needs the browser's identity provider session, and Google refuses to sign in inside an app. */
export function isConnectorSignIn(url: string): boolean {
  try { return /^\/api\/integrations\/connectors\/[^/]+\/oauth\/start$/.test(new URL(url).pathname) } catch { return false }
}

export function opensInBrowser(url: string): boolean {
  try { return ["https:", "http:", "mailto:"].includes(new URL(url).protocol) } catch { return false }
}

/** `moyai://sessions/<id>` */
export function deepLinkPath(url: string): string | null {
  const id = /^moyai:\/\/sessions\/([\w-]+)\/?$/.exec(url)?.[1]
  return id ? `/sessions/${id}` : null
}

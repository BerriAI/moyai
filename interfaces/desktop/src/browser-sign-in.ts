import { randomBytes } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { ACCESS_COOKIE, DESKTOP_SIGN_IN_PATH } from "../../../packages/shared/src/desktop"
import { desktopKeyPair, openSignIn, type SignInCookies } from "../../../packages/shared/src/desktop-sign-in"

const ATTEMPT_MS = 10 * 60_000
export const SIGN_IN_COOKIES = ["moyai_account", "moyai_session"].flatMap(name => [name, `__Host-${name}`]).concat(ACCESS_COOKIE)

export interface SignInAttempt {
  /** Open this in the system browser. */
  url: string
  /** Resolves to null when the attempt is closed or times out. */
  cookies: Promise<SignInCookies | null>
  close(): void
}

/** Waits on a loopback port for the browser to come back with a session encrypted to this attempt. */
export async function startSignIn(origin: string): Promise<SignInAttempt> {
  const keys = desktopKeyPair()
  const state = randomBytes(32).toString("base64url")
  const { promise, resolve } = Promise.withResolvers<SignInCookies | null>()
  // The session arrives in the URL, and three full-size cookies outgrow Node's 16 KB default.
  const server = createServer({ maxHeaderSize: 64 * 1024 }, (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    const reply = (status: number, message: string) => response.writeHead(status, {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", connection: "close",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    }).end(`<!doctype html><title>Moyai</title><meta name="color-scheme" content="light dark">
<body style="font:15px system-ui;display:grid;place-items:center;height:90vh"><p>${message}</p></body>`)
    if (request.method !== "GET" || url.pathname !== "/signed-in" || url.searchParams.get("state") !== state) {
      return reply(404, "Start signing in from the Moyai app.")
    }
    try {
      const cookies = openSignIn(url.searchParams.get("session") ?? "", keys, state)
        .filter(cookie => SIGN_IN_COOKIES.includes(cookie.name))
      reply(200, "You’re signed in. You can close this tab and return to Moyai.")
      finish(cookies)
    } catch {
      reply(400, "Sign-in failed. Start again from the Moyai app.")
    }
  })
  let timer: NodeJS.Timeout | undefined
  function finish(cookies: SignInCookies | null) {
    clearTimeout(timer)
    server.close()
    resolve(cookies)
  }
  await new Promise<void>((ready, failed) => server.once("error", failed).listen(0, "127.0.0.1", ready))
  timer = setTimeout(() => finish(null), ATTEMPT_MS)
  const url = new URL(DESKTOP_SIGN_IN_PATH, origin)
  url.search = new URLSearchParams({ key: keys.publicKey, port: String((server.address() as AddressInfo).port), state }).toString()
  return { url: url.href, cookies: promise, close: () => finish(null) }
}

/** Cloudflare's session length is set by its admin, so read it from the token. Moyai checks its own expiry. */
export function cookieExpiry(name: string, value: string, now = Date.now() / 1000): number {
  if (name === ACCESS_COOKIE) {
    try {
      const { exp } = JSON.parse(Buffer.from(value.split(".")[1], "base64url").toString("utf8")) as { exp?: unknown }
      if (typeof exp === "number") return exp
    } catch { /* Fall through to the default. */ }
  }
  return now + 7 * 86_400
}

import { createHmac } from "node:crypto"
import { request as httpRequest, type IncomingHttpHeaders } from "node:http"
import { request as httpsRequest } from "node:https"
import { Readable } from "node:stream"
import type { FastifyReply, FastifyRequest } from "fastify"

export const runnerPreviewPath = "/_moyai_runner_preview"
export const previewCookie = "__Host-moyai-preview"
export const previewUnavailableHeader = "x-moyai-preview-unavailable"
export const previewPortKey = (key: string, port: number) => createHmac("sha256", key).update("preview-port:" + port).digest("base64url")
const hop = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host", "forwarded", "clear-site-data", "alt-svc"])
const platformHeader = /^(?:x-moyai-|x-forwarded-|x-original-|x-real-ip$|cf-|cdn-loop$|opensandbox-|sandbox-api-key$|x-amzn-oidc-|x-auth-request-|x-envoy-|traceparent$|tracestate$|baggage$|x-b3-|b3$)/i
const platformCookie = /^(?:__(?:Host-|Secure-)?moyai[\w-]*|moyai[\w-]*|CF_[\w-]+|cf_[\w-]+)=/i

export function previewHeaders(headers: IncomingHttpHeaders) {
  const extraHop = new Set((headers.connection ?? "").toLowerCase().split(",").map(part => part.trim()))
  const clean: IncomingHttpHeaders = {}
  for (const [name, value] of Object.entries(headers)) {
    if (!hop.has(name) && !extraHop.has(name) && !platformHeader.test(name)) clean[name] = value
  }
  if (clean.cookie) {
    clean.cookie = clean.cookie.split(";").map(value => value.trim()).filter(value => !platformCookie.test(value)).join("; ")
    if (!clean.cookie) delete clean.cookie
  }
  if (clean["set-cookie"]) {
    clean["set-cookie"] = clean["set-cookie"].filter(value => !platformCookie.test(value.trim()))
      .map(value => value.replace(/;\s*domain\s*=[^;]*/gi, ""))
    if (!clean["set-cookie"].length) delete clean["set-cookie"]
  }
  return clean
}

export function previewFrameHeaders(headers: IncomingHttpHeaders, ui: string) {
  delete headers["x-frame-options"]
  const upstream = headers["content-security-policy"]
  const policies = (Array.isArray(upstream) ? upstream : [upstream ?? ""]).flatMap(value => value.split(","))
    .map(policy => policy.split(";").map(directive => directive.trim())
      .filter(directive => directive && !/^frame-ancestors(?:\s|$)/i.test(directive)).join("; "))
    .filter(Boolean)
  headers["content-security-policy"] = [`frame-ancestors ${ui}; worker-src 'none'`, ...policies].join(", ")
}

export function proxyPreviewHttp(request: FastifyRequest, reply: FastifyReply, endpoint: URL,
  path: string, headers: IncomingHttpHeaders, modify?: (headers: IncomingHttpHeaders) => void,
  unavailable?: (status: number) => void) {
  return new Promise<void>(resolve => {
    const send = endpoint.protocol === "https:" ? httpsRequest : httpRequest
    const remote = send(endpoint, { path, method: request.method, headers }, response => {
      clearTimeout(timeout)
      if (unavailable && response.statusCode === 502 && response.headers[previewUnavailableHeader] === "1") {
        response.resume()
        unavailable(502)
        resolve()
        return
      }
      const head = previewHeaders(response.headers)
      modify?.(head)
      reply.code(response.statusCode ?? 502).headers(head).send(response)
      resolve()
    })
    const stop = () => remote.destroy()
    reply.raw.once("close", stop)
    const timeout = setTimeout(stop, 30_000)
    timeout.unref()
    remote.once("error", () => {
      clearTimeout(timeout)
      if (!reply.sent) {
        if (unavailable) unavailable(502)
        else reply.code(502).header(previewUnavailableHeader, "1").header("cache-control", "no-store").send("Preview stopped — app not running.")
      }
      resolve()
    })
    if (request.body instanceof Readable) request.body.once("error", stop).pipe(remote)
    else remote.end()
  })
}

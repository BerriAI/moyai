import { request as httpRequest, type IncomingHttpHeaders } from "node:http"
import { request as httpsRequest } from "node:https"
import { Readable } from "node:stream"
import type { FastifyReply, FastifyRequest } from "fastify"

export const runnerPreviewPath = "/_moyai_runner_preview"
export const previewCookie = "__Host-moyai-preview"
const hop = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host", "forwarded", "clear-site-data", "alt-svc"])
const platformHeader = /^(?:x-moyai-|x-forwarded-|x-original-|x-real-ip$|cf-|cdn-loop$|opensandbox-|sandbox-api-key$)/i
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

export function proxyPreviewHttp(request: FastifyRequest, reply: FastifyReply, endpoint: URL,
  path: string, headers: IncomingHttpHeaders, modify?: (headers: IncomingHttpHeaders) => void) {
  return new Promise<void>(resolve => {
    const send = endpoint.protocol === "https:" ? httpsRequest : httpRequest
    const remote = send(endpoint, { path, method: request.method, headers }, response => {
      const head = previewHeaders(response.headers)
      modify?.(head)
      reply.code(response.statusCode ?? 502).headers(head).send(response)
      resolve()
    })
    const stop = () => remote.destroy()
    reply.raw.once("close", stop)
    remote.setTimeout(30_000, stop)
    remote.once("error", () => {
      if (!reply.sent) reply.code(502).header("cache-control", "no-store").send("Preview stopped — app not running.")
      resolve()
    })
    if (request.body instanceof Readable) request.body.once("error", stop).pipe(remote)
    else remote.end()
  })
}

import { Readable } from "node:stream"
import type { FastifyReply, FastifyRequest } from "fastify"

/** Forwards a ranged media response from the runner. Only the listed types reach the browser. */
export async function proxyMedia(
  request: FastifyRequest, reply: FastifyReply, types: readonly string[],
  open: (signal: AbortSignal, range: string | undefined) => Promise<Response | undefined>,
) {
  // Bound the wait for headers, then let the client finish or cancel the download.
  const download = new AbortController()
  reply.raw.once("close", () => download.abort())
  const timeout = setTimeout(() => download.abort(), 30000)
  const range = request.headers["if-range"] ? undefined : request.headers.range
  const response = await open(download.signal, range).finally(() => clearTimeout(timeout))
  const type = response?.headers.get("content-type")
  if (response?.status === 416) {
    await response.body?.cancel()
    const range = response.headers.get("content-range")
    if (range) reply.header("content-range", range)
    return reply.code(416).send()
  }
  if (!response?.ok || !type || !types.includes(type)) {
    await response?.body?.cancel()
    return reply.code(404).send()
  }
  for (const name of ["accept-ranges", "content-range", "content-length"]) {
    const value = response.headers.get(name)
    if (value) reply.header(name, value)
  }
  return reply.code(response.status).type(type).header("x-content-type-options", "nosniff")
    .send(response.body ? Readable.fromWeb(response.body) : undefined)
}

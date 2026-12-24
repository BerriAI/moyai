import type { FileHandle } from "node:fs/promises"
import type { FastifyReply, FastifyRequest } from "fastify"

/**
 * Sends an open file, honoring a single byte range so browsers can seek. Reads the
 * already verified descriptor, never a reopened path, and closes it when done.
 */
export async function sendFile(request: FastifyRequest, reply: FastifyReply, { handle, size, type }: { handle: FileHandle; size: number; type: string }) {
  reply.type(type).header("accept-ranges", "bytes")
  if (request.method === "HEAD") {
    await handle.close()
    return reply.header("content-length", size).send()
  }
  const range = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.range ?? "")
  if (range && (range[1] || range[2]) && !request.headers["if-range"]) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
    if (start > end) {
      await handle.close()
      return reply.code(416).header("content-range", `bytes */${size}`).send()
    }
    reply.code(206).header("content-range", `bytes ${start}-${end}/${size}`)
    return reply.header("content-length", end - start + 1).send(handle.createReadStream({ start, end }))
  }
  return reply.header("content-length", size).send(handle.createReadStream({ end: Math.max(0, size - 1) }))
}

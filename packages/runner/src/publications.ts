import { relative, resolve } from "node:path"
import type { FastifyInstance } from "fastify"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { ArtifactPath, MAX_ARTIFACT_BYTES, PreviewName, PreviewPort, PreviewPorts, type RunnerTurnRequest } from "@moyai/shared"
import { z } from "zod"
import { openAttachment } from "./attachments.js"
import { configuredServer } from "./relay.js"
import { registerTurnMcp } from "./turn-mcp.js"

export const publicationsPath = "/publications/mcp"

const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], isError })

export function registerPublications(app: FastifyInstance, workspace: string) {
  const mcp = registerTurnMcp(app, publicationsPath)
  return {
    begin(turn: RunnerTurnRequest, abort: AbortSignal) {
      const grant = turn.publication
      const base = configuredServer()
      if (!grant || !base) return
      const endpoint = base + "/api/internal/publications/" + encodeURIComponent(turn.runId)
      return mcp.begin(abort, signal => {
        const server = new McpServer({ name: "publications", version: "1.0.0" })
        const publish = async (data: object, toolSignal: AbortSignal) => {
          const response = await fetch(endpoint, {
            method: "POST", redirect: "error", signal: AbortSignal.any([signal, toolSignal, AbortSignal.timeout(15000)]),
            headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" },
            body: JSON.stringify({ ...data, writerEpoch: turn.writerEpoch }),
          })
          await response.body?.cancel()
          return response.ok
        }
        server.registerTool("attach_file", {
          description: "Attach a copy of a workspace file to the Moyai chat so the user can open it from the session. Never attach secrets. Files must be at most 2 MiB.",
          inputSchema: { path: z.string().min(1).max(4096) },
        }, async ({ path }, extra) => {
          try {
            const local = ArtifactPath.parse(relative(workspace, resolve(workspace, path)))
            const { handle, size } = await openAttachment(workspace, path)
            let bytes: Buffer
            try {
              if (size > MAX_ARTIFACT_BYTES) return result("Choose a workspace file up to 2 MiB.", true)
              bytes = Buffer.alloc(size + 1)
              if ((await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== size) {
                return result("The file changed while it was being read.", true)
              }
            } finally { await handle.close() }
            const ok = await publish({ kind: "artifact", path: local, content: bytes.subarray(0, size).toString("base64") }, extra.signal)
            return ok ? result("Attached to chat.") : result("Moyai did not accept this attachment.", true)
          } catch { return result("Could not attach the workspace file.", true) }
        })
        if (grant.previewsEnabled) server.registerTool("publish_preview", {
          description: "Post an Open preview card for a running HTTP app. Specify port, or ports ordered with the main app first. Reuse the same name to update the app without changing the main preview URL.",
          inputSchema: { name: PreviewName, port: PreviewPort.optional(), ports: PreviewPorts.optional() },
        }, async ({ name, port, ports }, extra) => {
          try {
            if ((port === undefined) === (ports === undefined)) return result("Specify either port or ports.", true)
            const ok = await publish({ kind: "preview", name, port, ports }, extra.signal)
            return ok ? result("Published an Open preview card in chat.") : result("Moyai did not accept the preview.", true)
          } catch { return result("Could not publish the preview.", true) }
        })
        return server
      })
    },
    end: mcp.end,
  }
}

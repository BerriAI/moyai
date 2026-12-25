import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { reveal, SecretList, SecretRead, type SecretRequest, type SecretSourceGrant } from "@moyai/shared"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { agentDirectoryMode, agentFileMode } from "./agent-isolation.js"
import { configuredServer } from "./relay.js"
import { failedTool } from "./tool-errors.js"
import { registerTurnMcp } from "./turn-mcp.js"

const Listing = z.object({
  entries: z.array(z.object({ id: z.string(), title: z.string() })),
  nextOffset: z.number().optional(),
})
const Value = z.object({ value: z.string().min(1) })

export function registerSecretSources(app: FastifyInstance, serverUrl?: string) {
  const origin = configuredServer(serverUrl)
  const mcp = registerTurnMcp(app, "/secrets/mcp")

  function begin(sources: SecretSourceGrant[], signal: AbortSignal, redact: (value: string) => void) {
    if (!origin || !sources.length) return
    let directory: string | undefined
    return mcp.begin(signal, active => {
      const server = new McpServer({ name: "secrets", version: "1.0.0" })
      const text = (text: string) => ({ isError: false, content: [{ type: "text" as const, text }] })
      async function request(input: SecretRequest) {
        const source = sources.find(({ id }) => id === input.source)
        if (!source) return failedTool("secrets.invalid_request", `Unknown source. Use one of: ${sources.map(({ id }) => id).join(", ")}.`)
        const { label } = source
        try {
          const response = await fetch(`${origin}/api/internal/secrets`, {
            method: "POST", body: JSON.stringify(input), redirect: "error",
            headers: { authorization: `Bearer ${reveal(source.token)}`, "content-type": "application/json" },
            signal: AbortSignal.any([active, AbortSignal.timeout(30_000)]),
          })
          if (!response.ok) {
            await response.body?.cancel()
            const { status } = response
            if (status === 404) return failedTool("secrets.no_match", "No unique match. List names and use the exact IDs.")
            if (status === 401 || status === 403) return failedTool("secrets.access_denied", `${label} access was denied for this turn (HTTP ${status}).`)
            if (status === 400) return failedTool("secrets.invalid_request", `${label} lookup request was invalid (HTTP ${status}).`)
            if (status >= 500) return failedTool("secrets.upstream_error", `${label} lookup failed upstream (HTTP ${status}).`)
            return failedTool("secrets.unavailable", `${label} access is unavailable for this turn (HTTP ${status}).`)
          }
          const data: unknown = await response.json()
          active.throwIfAborted()
          if (input.action === "list") return text(JSON.stringify(Listing.parse(data)))
          const { value } = Value.parse(data)
          redact(value)
          // Keep the value outside checkpointed files and out of MCP results.
          if (!directory) {
            const root = existsSync("/dev/shm") ? "/dev/shm" : tmpdir()
            const created = mkdtempSync(join(root, "moyai-secrets-"))
            active.addEventListener("abort", () => rmSync(created, { recursive: true, force: true }), { once: true })
            chmodSync(created, agentDirectoryMode)
            directory = created
          }
          const path = join(directory, randomUUID())
          writeFileSync(path, value, { flag: "wx", mode: agentFileMode })
          return text(JSON.stringify({ path }))
        } catch {
          if (active.aborted) return failedTool("secrets.cancelled", `The turn ended before the ${label} lookup finished.`)
          return failedTool("secrets.lookup_failed", `Could not retrieve the requested ${label} data.`)
        }
      }
      const layout = sources.map(({ id, label, levels }) => `${label} (source "${id}") has the path [${levels.join(", ")}].`).join(" ")
      server.registerTool("list_secrets", {
        description: `List what the connected secret managers hold, one level at a time. ${layout} Start with an empty path and add one title or ID per level. Filter by query and pass nextOffset as offset for more results.`,
        inputSchema: SecretList.shape,
      }, input => request({ action: "list", ...input }))
      server.registerTool("use_secret", {
        description: `Use one authorized secret by its full path of exact titles or IDs. ${layout} Returns a private file path for this turn. Read it inside the command that needs it. Never print the value or save it in the workspace.`,
        inputSchema: SecretRead.shape,
      }, input => request({ action: "read", ...input }))
      return server
    })
  }

  app.addHook("onClose", async () => mcp.end())
  return { begin, end: mcp.end }
}

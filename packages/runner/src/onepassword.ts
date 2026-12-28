import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { OnePasswordField, OnePasswordList, OnePasswordMiss, type OnePasswordRequest } from "@moyai/shared"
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
const Field = z.object({ value: z.string().min(1) })

function describeMiss({ missing, reason }: OnePasswordMiss) {
  if (reason === "ambiguous") return `Several ${missing}s share that title. Do not repeat this lookup; use one of these IDs.`
  if (reason === "empty") return "That field has no value. Do not repeat this lookup; choose another field or ask for it to be filled in."
  return `No ${missing} with that title or ID is visible to this 1Password connection. Do not repeat this lookup; list names without a query or ask which one to use.`
}

export function registerOnePassword(app: FastifyInstance, serverUrl?: string) {
  const origin = configuredServer(serverUrl)
  const mcp = registerTurnMcp(app, "/onepassword/mcp")

  function begin(grant: string, signal: AbortSignal, redact: (value: string) => void) {
    if (!origin) return
    let directory: string | undefined
    return mcp.begin(signal, active => {
      const server = new McpServer({ name: "onepassword", version: "1.0.0" })
      const text = (text: string) => ({ isError: false, content: [{ type: "text" as const, text }] })
      async function request(input: z.infer<typeof OnePasswordRequest>) {
        try {
          const response = await fetch(`${origin}/api/internal/onepassword`, {
            method: "POST", body: JSON.stringify(input), redirect: "error",
            headers: { authorization: `Bearer ${grant}`, "content-type": "application/json" },
            signal: AbortSignal.any([active, AbortSignal.timeout(30_000)]),
          })
          if (!response.ok) {
            const { status } = response
            if (status === 404) {
              const miss = OnePasswordMiss.safeParse(await response.json().catch(() => undefined))
              active.throwIfAborted()
              if (miss.success) return text(JSON.stringify({ found: false, ...miss.data, message: describeMiss(miss.data) }))
              return failedTool("onepassword.no_match", "No unique match. List names and use the exact IDs.")
            }
            await response.body?.cancel()
            if (status === 401 || status === 403) return failedTool("onepassword.access_denied", `1Password access was denied for this turn (HTTP ${status}).`)
            if (status === 400) return failedTool("onepassword.invalid_request", `1Password lookup request was invalid (HTTP ${status}).`)
            if (status >= 500) return failedTool("onepassword.upstream_error", `1Password lookup failed upstream (HTTP ${status}).`)
            return failedTool("onepassword.unavailable", `1Password access is unavailable for this turn (HTTP ${status}).`)
          }
          const data: unknown = await response.json()
          active.throwIfAborted()
          if (!("field" in input)) return text(JSON.stringify(Listing.parse(data)))
          const { value } = Field.parse(data)
          redact(value)
          // Keep the field outside checkpointed files and out of MCP results.
          if (!directory) {
            const root = existsSync("/dev/shm") ? "/dev/shm" : tmpdir()
            const created = mkdtempSync(join(root, "moyai-onepassword-"))
            active.addEventListener("abort", () => rmSync(created, { recursive: true, force: true }), { once: true })
            chmodSync(created, agentDirectoryMode)
            directory = created
          }
          const path = join(directory, randomUUID())
          writeFileSync(path, value, { flag: "wx", mode: agentFileMode })
          return text(JSON.stringify({ path }))
        } catch {
          if (active.aborted) return failedTool("onepassword.cancelled", "The turn ended before the 1Password lookup finished.")
          return failedTool("onepassword.lookup_failed", "Could not retrieve the requested 1Password data.")
        }
      }
      server.registerTool("list_onepassword", {
        description: "List 1Password vaults, items in a vault, or field names in a vault and item. Use titles or IDs. Filter by query and pass nextOffset as offset for more results.",
        inputSchema: OnePasswordList.shape,
      }, request)
      server.registerTool("use_onepassword_field", {
        description: "Use one authorized 1Password field by exact title or ID. Returns a private file path for this turn. Read it inside the command that needs it. Never print the value or save it in the workspace.",
        inputSchema: OnePasswordField.shape,
      }, request)
      return server
    })
  }

  app.addHook("onClose", async () => mcp.end())
  return { begin, end: mcp.end }
}

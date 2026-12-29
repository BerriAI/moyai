import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { OnePasswordField, OnePasswordList, type OnePasswordRequest } from "@moyai/shared"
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
const Miss = z.object({
  missing: z.enum(["vault", "item", "field"]),
  entries: z.array(z.object({ id: z.string(), title: z.string() })).max(20),
  more: z.boolean().optional(),
})

// Say which name did not resolve and what the agent can pick instead, so one retry is enough.
function noMatch(input: z.infer<typeof OnePasswordRequest>, body: unknown) {
  const miss = Miss.safeParse(body)
  if (!miss.success) return "No unique match. List names and use the exact IDs."
  const { missing, entries, more } = miss.data
  const name = missing !== "field" ? input[missing] : "field" in input ? input.field : undefined
  const container = missing === "vault" ? "" : missing === "item" ? " in that vault" : " with a value in that item"
  const problem = name === undefined ? "An item needs its vault."
    : `No unique ${missing} named ${JSON.stringify(name)}${container}. Names must match a title exactly, including case.`
  if (!entries.length) return `${problem} There are no ${missing}s${container} to pick from.`
  // Point at the unfiltered listing: a query built from the failed name could hide the names left out.
  const scope = missing === "vault" ? "with no arguments" : missing === "item" ? "with only this vault" : "with this vault and item"
  const rest = more ? ` More exist; call list_onepassword ${scope} to page through them.` : ""
  return `${problem} Retry with one of these ${missing} IDs: ${JSON.stringify(entries)}.${rest}`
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
              const body: unknown = await response.json().catch(() => undefined)
              active.throwIfAborted()
              return failedTool("onepassword.no_match", noMatch(input, body))
            }
            await response.body?.cancel()
            if (status === 401 || status === 403) return failedTool("onepassword.access_denied", `1Password access was denied for this turn (HTTP ${status}).`)
            if (status === 400) return failedTool("onepassword.invalid_request", `1Password lookup request was invalid (HTTP ${status}).`)
            if (status >= 500) return failedTool("onepassword.upstream_error", `1Password lookup failed upstream (HTTP ${status}).`)
            return failedTool("onepassword.unavailable", `1Password access is unavailable for this turn (HTTP ${status}).`)
          }
          const data: unknown = await response.json()
          active.throwIfAborted()
          if (!("field" in input)) {
            const listing = Listing.parse(data)
            if (listing.entries.length) return text(JSON.stringify(listing))
            // An empty page is a valid answer. Say so, so the agent does not read it as a failure.
            const filtered = input.query !== undefined || !!input.offset
            const note = filtered ? "Nothing matched. Drop the query or offset to see every name."
              : `${input.item ? "That item has no fields" : input.vault ? "That vault has no items" : "No vaults are visible"}. There is nothing to list here.`
            return text(JSON.stringify({ ...listing, note }))
          }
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
        description: "List 1Password vaults, items in a vault, or field names in a vault and item. Call it with no arguments first to get the vault names; do not guess names. vault and item must be an exact title (case-sensitive) or an ID from an earlier listing. query filters titles by substring, and an empty list means nothing matched. Pass nextOffset as offset for more results.",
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

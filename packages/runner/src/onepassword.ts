import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { OnePasswordField, OnePasswordList, SECRET_PROXY_HEADER, SecretProxyGrant, type OnePasswordRequest } from "@moyai/shared"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { agentDirectoryMode, agentFileMode } from "./agent-isolation.js"
import { configuredServer } from "./relay.js"
import { registerTurnMcp } from "./turn-mcp.js"

const Listing = z.object({
  entries: z.array(z.object({ id: z.string(), title: z.string() })),
  nextOffset: z.number().optional(),
})
const Field = z.object({ value: z.string().min(1), secretProxy: SecretProxyGrant.optional() })
class Refused extends Error {}
type FieldValue = z.infer<typeof Field>
type Exchange = (run: (token: string | undefined) => Promise<FieldValue>) => Promise<FieldValue>

export function registerOnePassword(app: FastifyInstance, serverUrl?: string, exchange: Exchange = run => run(undefined)) {
  const origin = configuredServer(serverUrl)
  const mcp = registerTurnMcp(app, "/onepassword/mcp")

  function begin(grant: string, signal: AbortSignal, redact: (value: string) => void) {
    if (!origin) return
    let directory: string | undefined
    return mcp.begin(signal, active => {
      const server = new McpServer({ name: "onepassword", version: "1.0.0" })
      const text = (text: string, isError = false) => ({ isError, content: [{ type: "text" as const, text }] })
      async function ask(input: z.infer<typeof OnePasswordRequest>, turnToken?: string): Promise<unknown> {
        const response = await fetch(`${origin}/api/internal/onepassword`, {
          method: "POST", body: JSON.stringify(input), redirect: "error",
          headers: {
            authorization: `Bearer ${grant}`, "content-type": "application/json",
            ...(turnToken && { [SECRET_PROXY_HEADER]: turnToken }),
          },
          signal: AbortSignal.any([active, AbortSignal.timeout(30_000)]),
        })
        if (!response.ok) {
          await response.body?.cancel()
          throw new Refused(response.status === 404 ? "No unique match. List names and use the exact IDs." : "1Password access is unavailable for this turn.")
        }
        const data: unknown = await response.json()
        active.throwIfAborted()
        return data
      }
      async function request(input: z.infer<typeof OnePasswordRequest>) {
        try {
          if (!("field" in input)) return text(JSON.stringify(Listing.parse(await ask(input))))
          const { value, secretProxy } = await exchange(async token => Field.parse(await ask(input, token)))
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
          if (!secretProxy) return text(JSON.stringify({ path }))
          return text(JSON.stringify({
            path, placeholder: true, hosts: secretProxy.hosts,
            note: "The file holds a placeholder. Moyai swaps in the real value when it is sent in an HTTPS request header to one of these hosts (* is any public host). It does not work in URLs, request bodies, local signing, SSH or database connections.",
          }))
        } catch (error) {
          if (error instanceof Refused) return text(error.message, true)
          return text("Could not retrieve the requested 1Password data.", true)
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

import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { FastifyInstance } from "fastify"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { z } from "zod"
import { SkillName, type RunnerTurnRequest, type SkillPage, type SkillRef } from "@moyai/shared"
import { readSkillArchive, readSkillZip } from "@moyai/shared/skill-archive"
import { assertHttpUrl } from "./acp-bridge.js"

const instructions = "This workspace keeps its skills in LiteLLM. For a requested skill or a task that depends on team procedures, templates or conventions, consult search_skills and use load_skill for relevant matches. Omit the query to browse. If the catalog is unavailable, continue without it."

class TurnSkills {
  readonly token = randomBytes(32).toString("hex")
  private readonly done = new AbortController()
  private readonly directories = new Set<string>()
  private readonly loaded = new Map<string, Promise<string>>()

  constructor(private readonly endpoint: string, private readonly credential: string, readonly signal: AbortSignal) {}

  private async request(body: object) {
    return fetch(this.endpoint, {
      method: "POST", body: JSON.stringify(body), redirect: "error",
      headers: { authorization: `Bearer ${this.credential}`, "content-type": "application/json" },
      signal: AbortSignal.any([this.done.signal, this.signal, AbortSignal.timeout(45_000)]),
    })
  }

  async search(query: string, offset: number) {
    const response = await this.request({ action: "search", query, offset })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error("Skills Hub unavailable.")
    }
    const { skills, nextOffset } = await response.json() as SkillPage
    return JSON.stringify({
      skills: skills.filter(s => s.portable).map(({ name, description }) => ({ name, description })),
      nextOffset,
    })
  }

  load(skill: string | SkillRef) {
    const name = typeof skill === "string" ? skill : skill.name
    // Reuse an explicitly selected version if the agent asks for it again.
    let operation = this.loaded.get(name)
    if (!operation) {
      operation = this.unpack(skill).catch(error => {
        this.loaded.delete(name)
        throw error
      })
      this.loaded.set(name, operation)
    }
    return operation
  }

  private async unpack(skill: string | SkillRef) {
    const name = typeof skill === "string" ? skill : skill.name
    const zip = await readSkillZip(await this.request({ action: "load", skill }))
    // A fresh directory outside the checkout cannot shadow a local skill or
    // be captured by a workspace checkpoint. Nothing in the ZIP is executed.
    const directory = await mkdtemp(join(tmpdir(), "moyai-skill-"))
    this.directories.add(directory)
    const { instructions, files } = await readSkillArchive(zip, async (file, data, executable) => {
      this.signal.throwIfAborted()
      this.done.signal.throwIfAborted()
      const path = join(directory, file)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, data, { flag: "wx", mode: executable ? 0o700 : 0o600 })
    })
    return `Skill /${name}\nDirectory: ${directory}\nFiles: ${files.join(", ")}\n\n${instructions}`
  }

  async close() {
    this.done.abort()
    await Promise.allSettled(this.loaded.values())
    await Promise.all([...this.directories].map(path => rm(path, { recursive: true, force: true })))
  }
}

async function result(call: () => Promise<string>) {
  try { return { content: [{ type: "text" as const, text: await call() }] } }
  catch {
    return { isError: true, content: [{ type: "text" as const, text: "Couldn’t load that skill from LiteLLM. Check access or retry." }] }
  }
}

function skillsMcp(turn: TurnSkills) {
  const server = new McpServer({ name: "skills", version: "1.0.0" }, {
    instructions,
  })
  server.registerTool("search_skills", {
    description: "Find skills available to this user by keyword. Omit query to browse. Pass nextOffset as offset for more results.",
    inputSchema: { query: z.string().optional(), offset: z.number().int().nonnegative().optional() },
  }, ({ query = "", offset = 0 }) => result(() => turn.search(query, offset)))
  server.registerTool("load_skill", {
    description: "Read a LiteLLM skill and make its supporting files available in the sandbox for this turn.",
    inputSchema: { name: SkillName },
  }, ({ name }) => result(() => turn.load(name)))
  return server
}

// Only the deployment can choose the relay. An incoming turn may opt into
// this endpoint, but cannot redirect the runner or its credential elsewhere.
function configuredRelay(publicUrl?: string) {
  if (!publicUrl) return
  try {
    const url = assertHttpUrl(publicUrl)
    if (url.search || url.hash) return
    return url.href.replace(/\/+$/, "") + "/api/internal/gateway/v1"
  } catch {
    return undefined
  }
}

export function registerSkills(app: FastifyInstance, serverUrl = process.env.MOYAI_INTERNAL_URL || process.env.MOYAI_PUBLIC_URL) {
  const relay = configuredRelay(serverUrl)
  let current: TurnSkills | undefined
  app.post("/skills/mcp", async (request, reply) => {
    if (!current || current.signal.aborted || request.headers.authorization !== `Bearer ${current.token}`) {
      return reply.code(403).send()
    }
    const server = skillsMcp(current)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    await server.connect(transport)
    reply.hijack()
    try { await transport.handleRequest(request.raw, reply.raw, request.body) }
    finally { await server.close() }
  })

  return {
    async begin(req: RunnerTurnRequest, signal: AbortSignal) {
      if (!req.skills) return
      if (!relay || relay !== req.gatewayBaseUrl) {
        if (req.skills.selected.length) throw new Error("Match the runner's MOYAI_INTERNAL_URL or MOYAI_PUBLIC_URL to the server to use skills.")
        return
      }
      const turn = new TurnSkills(relay + "/skills", req.skills.token, signal)
      current = turn
      const selected = []
      for (const skill of req.skills.selected) {
        try { selected.push(await turn.load(skill)) }
        catch { throw new Error(`Couldn’t load /${skill.name}. Select it again or send without it.`) }
      }
      const address = app.server.address()
      return {
        prompt: selected.length ? `${selected.join("\n\n")}\n\nUser request:\n${req.prompt}` : req.prompt,
        skillServer: address && typeof address !== "string"
          ? { url: `http://localhost:${address.port}/skills/mcp`, token: turn.token, instructions } : undefined,
      }
    },
    async end() {
      const turn = current
      current = undefined
      await turn?.close()
    },
  }
}

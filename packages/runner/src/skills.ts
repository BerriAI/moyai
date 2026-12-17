import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { FastifyInstance } from "fastify"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { z } from "zod"
import {
  SkillName,
  SkillPublishFileSchema,
  SkillScope,
  type RunnerTurnRequest,
  type SkillPage,
  type SkillPublishInput,
  type SkillPublishResult,
  type SkillRef,
} from "@moyai/shared"
import { readSkillArchive, readSkillZip } from "@moyai/shared/skill-archive"
import { configuredRelay, configuredServer } from "./relay.js"
import {
  ORCHESTRATION_SKILL_CONTENT,
  ORCHESTRATION_SKILL_DESCRIPTION,
  ORCHESTRATION_SKILL_NAME,
} from "./orchestration-skill.js"

const BUILTIN_SKILLS = [
  {
    name: ORCHESTRATION_SKILL_NAME,
    description: ORCHESTRATION_SKILL_DESCRIPTION,
    content: ORCHESTRATION_SKILL_CONTENT,
  },
] as const

const instructions = "This workspace has built-in Moyai skills (including moyai-orchestration for managing child sessions and bots) and may also have skills in LiteLLM Skills Hub. Use search_skills to discover skills, load_skill to read one, and save_skill to publish a new or updated skill to LiteLLM with scope personal, team, or org (default personal; confirm with the user before publishing team or org skills). Omit the query to browse. If the remote catalog is unavailable, built-in skills still work."

class TurnSkills {
  readonly token = randomBytes(32).toString("hex")
  private readonly done = new AbortController()
  private readonly directories = new Set<string>()
  private readonly loaded = new Map<string, Promise<string>>()

  constructor(
    private readonly endpoint: string | undefined,
    private readonly credential: string | undefined,
    readonly signal: AbortSignal,
  ) {}

  private async request(body: object) {
    if (!this.endpoint || !this.credential) throw new Error("Skills Hub unavailable.")
    return fetch(this.endpoint, {
      method: "POST", body: JSON.stringify(body), redirect: "error",
      headers: { authorization: `Bearer ${this.credential}`, "content-type": "application/json" },
      signal: AbortSignal.any([this.done.signal, this.signal, AbortSignal.timeout(45_000)]),
    })
  }

  private matchingBuiltins(query: string) {
    const needle = query.trim().toLowerCase()
    return BUILTIN_SKILLS
      .filter((s) => !needle || s.name.toLowerCase().includes(needle) || s.description.toLowerCase().includes(needle))
      .map(({ name, description }) => ({ name, description }))
  }

  async search(query: string, offset: number) {
    const builtins = offset === 0 ? this.matchingBuiltins(query) : []
    if (!this.endpoint || !this.credential) {
      return JSON.stringify({ skills: builtins, nextOffset: null })
    }
    try {
      const response = await this.request({ action: "search", query, offset })
      if (!response.ok) {
        await response.body?.cancel()
        if (builtins.length > 0) return JSON.stringify({ skills: builtins, nextOffset: null })
        throw new Error("Skills Hub unavailable.")
      }
      const { skills, nextOffset } = await response.json() as SkillPage
      const remote = skills.filter(s => s.portable).map(({ name, description }) => ({ name, description }))
      const seen = new Set(remote.map(s => s.name))
      return JSON.stringify({
        skills: [...builtins.filter(s => !seen.has(s.name)), ...remote],
        nextOffset,
      })
    } catch (error) {
      if (builtins.length > 0) return JSON.stringify({ skills: builtins, nextOffset: null })
      throw error
    }
  }

  load(skill: string | SkillRef) {
    const name = typeof skill === "string" ? skill : skill.name
    const builtin = BUILTIN_SKILLS.find((s) => s.name === name)
    if (builtin) {
      return Promise.resolve(`Skill /${builtin.name}\n\n${builtin.content}`)
    }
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

  async publish(input: SkillPublishInput) {
    const response = await this.request({ action: "publish", input })
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as Record<string, unknown>
      const detail = typeof body.message === "string" ? body.message
        : typeof body.error === "string" ? body.error
        : "Couldn’t publish that skill to LiteLLM."
      throw new Error(detail)
    }
    const published = await response.json() as SkillPublishResult
    // Clear any cached copy so subsequent load_skill calls fetch the published version.
    this.loaded.delete(published.name)
    return JSON.stringify(published)
  }

  async close() {
    this.done.abort()
    await Promise.allSettled(this.loaded.values())
    await Promise.all([...this.directories].map(path => rm(path, { recursive: true, force: true })))
  }
}

async function result(call: () => Promise<string>, exposeError = false) {
  try { return { content: [{ type: "text" as const, text: await call() }] } }
  catch (error) {
    const message = exposeError && error instanceof Error && error.message
      ? error.message
      : "Couldn’t load that skill from LiteLLM. Check access or retry."
    return { isError: true, content: [{ type: "text" as const, text: message }] }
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
  server.registerTool("save_skill", {
    description: "Publish a new or updated skill to LiteLLM Skills Hub under the current user's account. Scope can be 'personal' (private to caller, immediate), 'team' (private to caller's team), or 'org' (public; admins publish immediately, members submit for review).",
    inputSchema: {
      name: SkillName,
      description: z.string().trim().min(1).max(1024),
      instructions: z.string().trim().min(1),
      scope: SkillScope.optional(),
      teamId: z.string().trim().min(1).optional(),
      version: z.string().trim().min(1).optional(),
      files: z.array(SkillPublishFileSchema).max(100).optional(),
    },
  }, ({ name, description, instructions: body, scope = "personal", teamId, version, files }) =>
    result(() => turn.publish({ name, description, instructions: body, scope, teamId, version, files }), true))
  return server
}

export function registerSkills(app: FastifyInstance, serverUrl?: string) {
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
      if (!req.skills) {
        if (!req.orchestration) return
        const turn = new TurnSkills(undefined, undefined, signal)
        current = turn
        const address = app.server.address()
        return {
          prompt: req.prompt,
          skillServer: address && typeof address !== "string"
            ? { url: `http://localhost:${address.port}/skills/mcp`, token: turn.token, instructions } : undefined,
        }
      }
      if (!relay || relay !== configuredServer(req.gatewayBaseUrl)) {
        if (req.skills.selected.length) throw new Error("Match the runner's MOYAI_INTERNAL_URL or MOYAI_PUBLIC_URL to the server to use skills.")
        if (!req.orchestration) return
        const turn = new TurnSkills(undefined, undefined, signal)
        current = turn
        const address = app.server.address()
        return {
          prompt: req.prompt,
          skillServer: address && typeof address !== "string"
            ? { url: `http://localhost:${address.port}/skills/mcp`, token: turn.token, instructions } : undefined,
        }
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

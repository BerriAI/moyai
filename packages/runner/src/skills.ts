import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { FastifyInstance } from "fastify"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { registerTurnMcp } from "./turn-mcp.js"
import { z } from "zod"
import { SkillName, type RunnerTurnRequest, type SkillPage, type SkillRef } from "@moyai/shared"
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

const instructions = "This workspace has built-in Moyai skills (including moyai-orchestration for managing child sessions and bots) and may also have team skills in LiteLLM. Use search_skills to discover skills and load_skill to read one. Omit the query to browse. If the remote catalog is unavailable, built-in skills still work. When the session owner explicitly asks to add or publish a skill, write it with add_skill."

class SkillsError extends Error {}

class TurnSkills {
  private readonly done = new AbortController()
  private readonly directories = new Set<string>()
  private readonly loaded = new Map<string, Promise<string>>()

  constructor(
    private readonly endpoint: string | undefined,
    private readonly credential: string | undefined,
    private readonly signal: AbortSignal,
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

  async add(name: string, description: string, instructions: string) {
    const response = await this.request({ action: "add", name, description, instructions })
    // The relay replies with its own sanitized message; upstream bodies never
    // reach the agent. Anything else falls back to the generic failure.
    const body = await response.json().catch(() => undefined) as { message?: unknown } | undefined
    const message = typeof body?.message === "string" && body.message.length <= 300 ? body.message : undefined
    if (response.ok && message) return message
    throw new SkillsError(message ?? "Couldn’t publish the skill to LiteLLM. Check access or retry.")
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
  catch (error) {
    const text = error instanceof SkillsError ? error.message : "Couldn’t load that skill from LiteLLM. Check access or retry."
    return { isError: true, content: [{ type: "text" as const, text }] }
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
  server.registerTool("add_skill", {
    description: "Publish a skill to the LiteLLM Skills Hub as the session owner, only when they explicitly ask to add or save a skill. Pass the SKILL.md markdown body as instructions. Admin accounts publish immediately; others open a review submission.",
    inputSchema: { name: SkillName, description: z.string().min(1), instructions: z.string().min(1) },
  }, ({ name, description, instructions }) => result(() => turn.add(name, description, instructions)))
  return server
}

export function registerSkills(app: FastifyInstance, serverUrl?: string) {
  const relay = configuredRelay(serverUrl)
  const mcp = registerTurnMcp(app, "/skills/mcp")
  let current: TurnSkills | undefined
  return {
    async begin(req: RunnerTurnRequest, signal: AbortSignal) {
      const remote = relay && relay === configuredServer(req.gatewayBaseUrl) ? req.skills : undefined
      if (!remote && req.skills?.selected.length) {
        throw new Error("Match the runner's MOYAI_INTERNAL_URL or MOYAI_PUBLIC_URL to the server to use skills.")
      }
      if (!remote && !req.orchestration) return
      const turn = new TurnSkills(remote ? relay + "/skills" : undefined, remote?.token, signal)
      current = turn
      const endpoint = mcp.begin(signal, () => skillsMcp(turn))
      const selected = []
      for (const skill of remote?.selected ?? []) {
        try { selected.push(await turn.load(skill)) }
        catch { throw new Error(`Couldn’t load /${skill.name}. Select it again or send without it.`) }
      }
      return {
        prompt: selected.length ? `${selected.join("\n\n")}\n\nUser request:\n${req.prompt}` : req.prompt,
        skillServer: endpoint && { ...endpoint, instructions },
      }
    },
    async end() {
      mcp.end()
      const turn = current
      current = undefined
      await turn?.close()
    },
  }
}

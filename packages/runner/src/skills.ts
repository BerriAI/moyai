import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { FastifyInstance } from "fastify"
import { trace } from "@opentelemetry/api"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { addManagement } from "./management.js"
import { registerTurnMcp } from "./turn-mcp.js"
import { z } from "zod"
import { alwaysLoadTools, GATEWAY_REQUEST_BYTES, SkillName, type RunnerTurnRequest, type SkillPage, type SkillRef } from "@moyai/shared"
import { readSkillArchive, readSkillZip } from "@moyai/shared/skill-archive"
import { configuredRelay, configuredServer } from "./relay.js"
import { failedTool, type SkillsErrorClass } from "./tool-errors.js"
import { agentDirectoryMode, agentFileMode } from "./agent-isolation.js"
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

// Static, relay-status-derived guidance only: upstream response text can carry
// gateway details that must not reach the agent (see skills.test.ts).
class SkillsError extends Error {
  constructor(readonly errorClass: SkillsErrorClass, message: string) { super(message) }
}

const SAFE_IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

function transportErrorType(error: unknown): string {
  const name = error instanceof DOMException ? error.name : error instanceof Error ? error.constructor.name : ""
  return SAFE_IDENTIFIER.test(name) ? name : "UnknownError"
}

function transportErrorCode(error: unknown): string | undefined {
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; depth < 4 && current && typeof current === "object" && !seen.has(current); depth++) {
    seen.add(current)
    const code = "code" in current ? (current as { code?: unknown }).code : undefined
    if (typeof code === "string" && SAFE_IDENTIFIER.test(code)) return code
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined
  }
  return undefined
}

function hubFailure(status: number, action: "load" | "search", name?: string) {
  trace.getActiveSpan()?.setAttribute("moyai.skills.relay_status", status)
  if (status === 401 || status === 403) {
    return new SkillsError("skills.access_denied", "Your LiteLLM account doesn’t have access to these skills. Ask the user to check their LiteLLM access.")
  }
  if (action === "load") {
    const label = name ? `Skill "/${name}"` : "This skill"
    if (status === 404) {
      // The Hub answers 404 both for a skill that is gone and for a private one this account cannot open.
      return new SkillsError("skills.not_found", `${label} can’t be loaded: it was removed or renamed, or it is private and not shared with this account. Use search_skills to check the available skill names. If the name is right, tell the user the skill’s owner has to share it; do not retry load_skill with this name.`)
    }
    if (status === 409) {
      return new SkillsError("skills.not_found", "This skill changed since it was selected. Use search_skills and load the current version.")
    }
    if (status === 422) {
      return new SkillsError("skills.archive_invalid", `${label} has no downloadable SKILL.md archive in LiteLLM and cannot be loaded. Do not retry load_skill or manage_skills download for it; report this to the skill’s publisher.`)
    }
  }
  if (status === 429) return new SkillsError("skills.rate_limited", "Skills Hub is busy. Try again in a moment.")
  return new SkillsError("skills.hub_unavailable", "Skills Hub could not complete the request. Try again shortly.")
}

// Writes that fail on the sandbox's own resources, not the archive's layout.
const SANDBOX_FS_FAILURES = new Set(["ENOSPC", "EDQUOT", "EMFILE", "ENFILE", "ENOMEM", "EIO", "EACCES", "EPERM", "EROFS", "EBUSY", "EAGAIN"])

// A schema rejection only tells the model "invalid arguments", so the name is
// checked here instead. Skill names are lowercase, so undoing a slash-command
// slash, one namespace prefix or capitals cannot select a different skill. A
// longer path is not a name, so its last segment is never loaded.
function skillName(input: string) {
  const name = input.trim().replace(/^\/?(?:[A-Za-z0-9-]+[/:])?(?=[^/:]*$)/, "").toLowerCase()
  if (SkillName.safeParse(name).success) return name
  throw new SkillsError("skills.invalid_name", "That is not a skill name. Skill names use only lowercase letters, digits and hyphens, for example release-notes. Use search_skills to find the exact name.")
}

const instructions = "This workspace has built-in Moyai skills (including moyai-orchestration for managing child sessions and bots) and may also have team skills in LiteLLM. Use search_skills to discover skills and load_skill to read one. Omit the query to browse. If the remote catalog is unavailable, built-in skills still work."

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
    if (!this.endpoint || !this.credential) {
      throw new SkillsError("skills.hub_unavailable", "Skills Hub is not connected for this turn. Only built-in skills are available; use search_skills to list them.")
    }
    try {
      return await fetch(this.endpoint, {
        method: "POST", body: JSON.stringify(body), redirect: "error",
        headers: { authorization: `Bearer ${this.credential}`, "content-type": "application/json" },
        signal: AbortSignal.any([this.done.signal, this.signal, AbortSignal.timeout(45_000)]),
      })
    } catch (error) {
      throw this.classifyTransport(error)
    }
  }

  // Keep turn cancellation distinct from a Hub failure: selected-skill preloads
  // rely on AbortError to stop the turn instead of degrading the load.
  private classifyTransport(error: unknown) {
    if (this.done.signal.aborted || this.signal.aborted) return error
    const code = transportErrorCode(error)
    trace.getActiveSpan()?.setAttributes({
      "moyai.skills.transport_error": transportErrorType(error),
      ...(code ? { "moyai.skills.transport_code": code } : {}),
    })
    if (error instanceof DOMException && error.name === "TimeoutError") {
      return new SkillsError("skills.hub_unavailable", "Skills Hub timed out. Try again shortly.")
    }
    return new SkillsError("skills.hub_unavailable", "Couldn’t reach Skills Hub. Try again shortly.")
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
        trace.getActiveSpan()?.setAttribute("moyai.skills.relay_status", response.status)
        if (builtins.length > 0) return JSON.stringify({ skills: builtins, nextOffset: null })
        throw hubFailure(response.status, "search")
      }
      let page: SkillPage
      try {
        page = await response.json() as SkillPage
      } catch (error) {
        // The body can fail after the headers arrived (stream reset, timeout
        // mid-read), which is still a Hub failure, not a load failure.
        throw this.classifyTransport(error)
      }
      if (!page || !Array.isArray(page.skills)) {
        throw new SkillsError("skills.hub_unavailable", "Skills Hub returned an unexpected response. Try again shortly.")
      }
      const { skills, nextOffset } = page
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
    trace.getActiveSpan()?.setAttribute("moyai.skills.name", name)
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
    const response = await this.request({ action: "load", skill })
    if (!response.ok) {
      await response.body?.cancel()
      throw hubFailure(response.status, "load", name)
    }
    let zip: Buffer
    try {
      zip = await readSkillZip(response)
    } catch (error) {
      // readSkillZip only streams and size-checks bytes: an oversized archive is
      // the publisher's fault, anything else is a download (transport) failure.
      if (error instanceof Error && error.message === "Skill exceeds LiteLLM’s archive size limit.") {
        throw new SkillsError("skills.archive_invalid", "This skill’s archive exceeds LiteLLM’s size limit. Report this to the skill’s publisher.")
      }
      throw this.classifyTransport(error)
    }
    // A fresh directory outside the checkout cannot shadow a local skill or
    // be captured by a workspace checkpoint. Nothing in the ZIP is executed.
    const directory = await mkdtemp(join(tmpdir(), "moyai-skill-"))
    this.directories.add(directory)
    await chmod(directory, agentDirectoryMode)
    let unpacked: Awaited<ReturnType<typeof readSkillArchive>>
    try {
      unpacked = await readSkillArchive(zip, async (file, data, executable) => {
        this.signal.throwIfAborted()
        this.done.signal.throwIfAborted()
        const path = join(directory, file)
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, data, { flag: "wx", mode: executable ? agentDirectoryMode : agentFileMode })
      })
    } catch (error) {
      if (this.done.signal.aborted || this.signal.aborted) throw error
      // Sandbox resource failures from the save callback are the runner's
      // fault and stay on the generic skills.load_failed fallback. Other
      // filesystem errors (EEXIST path collisions, ENOTDIR, ENAMETOOLONG)
      // come from the archive's own layout, like its validation failures.
      if (error instanceof Error && SANDBOX_FS_FAILURES.has(String((error as NodeJS.ErrnoException).code))) throw error
      throw new SkillsError("skills.archive_invalid", "This skill’s archive is invalid. Report this to the skill’s publisher.")
    }
    const { instructions, files } = unpacked
    return `Skill /${name}\nDirectory: ${directory}\nFiles: ${files.join(", ")}\n\n${instructions}`
  }

  async save(name: string, data: Buffer) {
    const directory = await mkdtemp(join(tmpdir(), "moyai-download-"))
    this.directories.add(directory)
    const path = join(directory, name)
    try {
      this.done.signal.throwIfAborted()
      await chmod(directory, agentDirectoryMode)
      await writeFile(path, data, { flag: "wx", mode: agentFileMode })
      this.done.signal.throwIfAborted()
      return path
    } catch (error) {
      await rm(directory, { recursive: true, force: true })
      throw error
    }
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
    if (error instanceof SkillsError) return failedTool(error.errorClass, error.message)
    const text = "Couldn’t load that skill from LiteLLM. Check access or retry."
    // Turn cancellation is not a skill failure; nobody reads this result.
    if (error instanceof DOMException && error.name === "AbortError") {
      return { isError: true, content: [{ type: "text" as const, text }] }
    }
    return failedTool("skills.load_failed", text)
  }
}

function skillsMcp(turn: TurnSkills) {
  const server = alwaysLoadTools(new McpServer({ name: "skills", version: "1.0.0" }, {
    instructions,
  }))
  server.registerTool("search_skills", {
    description: "Find skills available to this user by keyword. Omit query to browse. Pass nextOffset as offset for more results.",
    inputSchema: { query: z.string().optional(), offset: z.number().int().nonnegative().optional() },
  }, ({ query = "", offset = 0 }) => result(() => turn.search(query, offset)))
  server.registerTool("load_skill", {
    description: "Read a LiteLLM skill and make its supporting files available in the sandbox for this turn.",
    inputSchema: { name: z.string().describe("Skill name from search_skills: lowercase letters, digits and hyphens, for example release-notes.") },
  }, ({ name }) => result(async () => turn.load(skillName(name))))
  return server
}

export function registerSkills(app: FastifyInstance, serverUrl?: string) {
  const relay = configuredRelay(serverUrl)
  const mcp = registerTurnMcp(app, "/skills/mcp", GATEWAY_REQUEST_BYTES)
  let current: TurnSkills | undefined
  return {
    async begin(req: RunnerTurnRequest, signal: AbortSignal, warn?: (message: string) => void) {
      const remote = relay && relay === configuredServer(req.gatewayBaseUrl) ? req.skills : undefined
      if (!remote && req.skills?.selected.length) {
        throw new Error("Match the runner's MOYAI_INTERNAL_URL or MOYAI_PUBLIC_URL to the server to use skills.")
      }
      if (!remote && !req.orchestration) return
      const turn = new TurnSkills(remote ? relay + "/skills" : undefined, remote?.token, signal)
      current = turn
      const endpoint = mcp.begin(signal, async (active, _reply, body) => {
        const server = skillsMcp(turn)
        if (remote?.management) {
          await addManagement(server, body, relay + "/management", remote.management, active, (name, bytes) => turn.save(name, bytes))
        }
        return server
      })
      const selected = []
      for (const skill of remote?.selected ?? []) {
        try { selected.push(await turn.load(skill)) }
        catch {
          signal.throwIfAborted()
          warn?.(`Couldn’t load /${skill.name}. Select it again or send without it.`)
          selected.push(`The selected skill /${skill.name} failed to load, so its instructions and files are unavailable this turn. Say so to the user in text before your next tool call.`)
        }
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

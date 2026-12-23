import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { z } from "zod"
import type { RunnerStreamEvent, RunnerTurnRequest } from "@moyai/shared"
import { control } from "./agent-isolation.js"

const exec = promisify(execFile)
export const client = "/usr/local/bin/moyai-claude-gateway"
export const nativeEnv = { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" }

export async function stopNativeClaude(reset = false) {
  await exec(control, ["native", reset ? "reset" : "stop"], { env: {}, timeout: 10_000 })
    .catch(() => { throw new Error("Could not isolate the Claude Code account.") })
}

// No inherited environment, shell, project settings, tools or MCP.
// Never propagate raw process errors, stderr, account JSON or stream frames.
async function invoke(args: string[], signal: AbortSignal, input: string | undefined, route: string) {
  const process = exec(control, ["native", "exec", client, ...args], {
    cwd: "/", env: { ...nativeEnv, MOYAI_CLAUDE_GATEWAY_URL: route }, signal, timeout: input ? 300_000 : 15_000, maxBuffer: 4 * 1024 * 1024,
  })
  process.child.stdin?.on("error", () => {}).end(input)
  try {
    return (await process).stdout
  } finally {
    await stopNativeClaude()
  }
}

const account = z.object({
  loggedIn: z.literal(true), authMethod: z.literal("claude.ai"), apiProvider: z.literal("firstParty"),
  email: z.string().email(), subscriptionType: z.literal("max"), planTier: z.literal("max_20x"),
})
const result = z.object({
  type: z.literal("result"), subtype: z.literal("success"), is_error: z.literal(false),
  session_id: z.string().uuid(), result: z.string().min(1), usage: z.object({ output_tokens: z.number().int().positive() }),
})

export const signIn = "Open this session in Moyai, then Computer → Open desktop → Sign in to Claude Code. Enter your personal LiteLLM key and connection token there. Sign in with your linked account and resend your message here. No request was sent to a model."

// One instance per live desktop binding. Only the client owns its session
// files. A new sandbox, owner or writer must sign in again.
export class NativeClaude {
  private resume?: string

  constructor(readonly email: string, readonly route: string, private readonly run = invoke) {}

  private async signedIn(signal: AbortSignal) {
    try {
      const info = account.parse(JSON.parse(await this.run(["auth", "status", "--json"], signal, undefined, this.route)))
      return info.email.toLowerCase() === this.email.toLowerCase()
    } catch {
      signal.throwIfAborted()
      return false
    }
  }

  async turn(prompt: string, signal: AbortSignal, emit: (event: RunnerStreamEvent) => void) {
    let text = signIn
    if (await this.signedIn(signal)) {
      try {
        const args = ["-p", "--output-format", "stream-json", "--verbose", "--setting-sources", "",
          "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands", "--tools", ""]
        if (this.resume) args.push("--resume", this.resume)
        const frames = (await this.run(args, signal, prompt, this.route)).trim().split("\n").map(line => JSON.parse(line))
        const init = frames.find(frame => frame.type === "system" && frame.subtype === "init")
        const limits = frames.filter(frame => frame.type === "rate_limit_event")
        const reply = result.parse(frames.at(-1))
        if (init?.apiKeySource !== "none" || init.session_id !== reply.session_id || init.tools?.length !== 0 ||
            (this.resume && reply.session_id !== this.resume) || !limits.length ||
            !limits.every(frame => frame.rate_limit_info?.isUsingOverage === false) ||
            !await this.signedIn(signal)) throw new Error()
        this.resume = reply.session_id
        text = reply.result
        emit({ type: "status", code: "claude_gateway",
          message: "Claude Code via LiteLLM · firstParty · max_20x · API key source none · overage false · output tokens " + reply.usage.output_tokens })
      } catch {
        throw new Error("Claude Code did not return a verified subscription result. Check the native login. No fallback was attempted.")
      }
    }
    emit({ type: "message", text })
    emit({ type: "complete", text })
  }
}

export function validateNativeRequest(req: RunnerTurnRequest) {
  if (!req.nativeClaude || !req.initiatorUserId || !req.computerKey || !req.slackOrigin || !req.streamMessages ||
      req.harness.id !== "claude-code" || !/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?\/anthropic\/claude-code\/[A-Za-z0-9_-]{1,128}$/.test(req.gatewayBaseUrl) ||
      req.gatewayApiKey || req.nativeStateKey ||
      req.nativeSessionId || req.workspacePreparation || req.steeringKey || req.personalSecrets || Object.keys(req.env).length) {
    throw new Error("Invalid native Claude Code binding.")
  }
}

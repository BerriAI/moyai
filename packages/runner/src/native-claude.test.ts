import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import type { RunnerStreamEvent } from "@moyai/shared"
import { NativeClaude, signIn } from "./native-claude.js"

const route = "https://gateway.example.org/anthropic/claude-code/personal"
const email = "owner@example.org"
const session = randomUUID()
const auth = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email, subscriptionType: "max", planTier: "max_20x" }
const init = { type: "system", subtype: "init", apiKeySource: "none", session_id: session, tools: [] }
const limit = { type: "rate_limit_event", rate_limit_info: { isUsingOverage: false } }
const result = { type: "result", subtype: "success", is_error: false, result: "pong", session_id: session, usage: { output_tokens: 4 } }
const stream = (...frames: object[]) => frames.map(frame => JSON.stringify(frame)).join("\n")

test("native Claude Code verifies every turn and resumes only the client's own session", async () => {
  const calls: string[][] = []
  const cli = new NativeClaude(email, route, async (args, _, input, gateway) => {
    assert.equal(gateway, route)
    calls.push(args)
    if (args[0] === "auth") return JSON.stringify(auth)
    assert.equal(input, "say pong")
    assert.ok(args.includes("--strict-mcp-config"))
    assert.equal(args[args.indexOf("--tools") + 1], "")
    return stream(init, limit, result)
  })
  for (let i = 0; i < 2; i++) {
    const events: RunnerStreamEvent[] = []
    await cli.turn("say pong", AbortSignal.timeout(1000), e => events.push(e))
    assert.equal(events.length, 3)
    assert.equal(events[0].type === "status" && events[0].code, "claude_gateway")
    assert.deepEqual(events.slice(1), [{ type: "message", text: "pong" }, { type: "complete", text: "pong" }])
    assert.ok(!JSON.stringify(events).includes(email))
    assert.ok(!JSON.stringify(events).includes(session))
  }
  assert.deepEqual(calls.map(c => c[0]), ["auth", "-p", "auth", "auth", "-p", "auth"])
  assert.ok(!calls[1].includes("--resume"))
  assert.deepEqual(calls[4].slice(-2), ["--resume", session])
})

test("signed out, wrong account, API key, wrong provider or wrong plan never starts inference", async () => {
  for (const patch of [{ loggedIn: false }, { email: "other@example.org" }, { authMethod: "api_key" },
    { apiProvider: "bedrock" }, { subscriptionType: "pro" }, { planTier: "max_5x" }]) {
    const calls: string[][] = []
    const cli = new NativeClaude(email, route, async args => {
      calls.push(args)
      return JSON.stringify({ ...auth, ...patch })
    })
    const events: RunnerStreamEvent[] = []
    await cli.turn("private prompt", AbortSignal.timeout(1000), e => events.push(e))
    assert.deepEqual(calls, [["auth", "status", "--json"]])
    assert.deepEqual(events.at(-1), { type: "complete", text: signIn })
  }
})

test("unproven usage, overage, account changes and CLI failures cannot produce a verified Slack reply", async () => {
  for (const output of [
    stream({ ...init, apiKeySource: "ANTHROPIC_API_KEY" }, limit, result),
    stream(init, { ...limit, rate_limit_info: { isUsingOverage: true } }, result),
    stream(init, result), stream(init, limit, { ...result, usage: { output_tokens: 0 } }),
    stream(init, limit, { ...result, is_error: true }), "private error",
    stream(init, limit, result),
  ]) {
    let checked = false
    const cli = new NativeClaude(email, route, async args => {
      if (args[0] !== "auth") return output
      const info = checked ? { ...auth, email: "other@example.org" } : auth
      checked = true
      return JSON.stringify(info)
    })
    const events: RunnerStreamEvent[] = []
    await assert.rejects(cli.turn("say pong", AbortSignal.timeout(1000), e => events.push(e)), /No fallback/)
    assert.deepEqual(events, [])
  }
})

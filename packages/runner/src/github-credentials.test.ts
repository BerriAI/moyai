import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { execFileSync } from "node:child_process"
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { DEFAULT_HARNESSES, RunnerTurnRequestSchema, type RunnerStreamEvent } from "@moyai/shared"
import { AcpBridge } from "./acp-bridge.js"
import { withGitHubCredentials } from "./github-credentials.js"
import { createWorkspaceBundle, extractWorkspaceBundle } from "./workspace.js"

const token = "github-installation-test-token-not-a-secret"
const isolatedEnv: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" }
delete isolatedEnv.GIT_CONFIG_COUNT

describe("GitHub credentials for a harness turn", () => {
  it("provides credentials only for HTTPS github.com and preserves unrelated Git configuration", () => {
    const baseEnv = { ...isolatedEnv, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.autocrlf", GIT_CONFIG_VALUE_0: "false" }
    const env = withGitHubCredentials(baseEnv, { GITHUB_TOKEN: token })
    const result = execFileSync("git", ["credential", "fill"], { env, input: "protocol=https\nhost=github.com\n\n", encoding: "utf8" })
    assert.match(result, /username=x-access-token/)
    assert.ok(result.includes(`password=${token}`))
    assert.equal(execFileSync("git", ["config", "--get", "core.autocrlf"], { env, encoding: "utf8" }).trim(), "false")
    for (const context of ["protocol=https\nhost=example.com\n\n", "protocol=http\nhost=github.com\n\n", "protocol=https\nhost=github.com.example.com\n\n"]) {
      assert.throws(() => execFileSync("git", ["credential", "fill"], { env, input: context, stdio: ["pipe", "pipe", "pipe"] }))
    }
    assert.equal(baseEnv.GIT_CONFIG_COUNT, "1")
    assert.ok(!Object.keys(env).filter((key) => key.startsWith("GIT_CONFIG_VALUE_")).some((key) => env[key]?.includes(token)))
  })

  it("clears inherited tokens when the next turn has no installation credential", () => {
    const inherited = { ...isolatedEnv, GH_TOKEN: "stale", GITHUB_TOKEN: "stale" }
    const env = withGitHubCredentials(inherited, { GH_TOKEN: "", GITHUB_TOKEN: "" })
    assert.equal(env.GH_TOKEN, undefined)
    assert.equal(env.GITHUB_TOKEN, undefined)
    assert.equal(inherited.GITHUB_TOKEN, "stale")
    assert.equal(withGitHubCredentials(inherited, { GH_TOKEN: token }).GITHUB_TOKEN, token)
  })

  it("refreshes ephemeral Git authentication in the actual ACP harness on native session resume", async () => {
    const root = await mkdtemp(join(tmpdir(), "moyai-github-acp-"))
    const originalPath = process.env.PATH
    try {
      await writeFile(join(root, "moyai-custom-acp"), `#!${process.execPath}
const { createInterface } = require("node:readline")
const { execFileSync } = require("node:child_process")
const send = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n")
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line)
  if (request.method === "initialize") send({ jsonrpc: "2.0", id: request.id, result: { agentCapabilities: { loadSession: true } } })
  else if (request.method === "session/new") send({ jsonrpc: "2.0", id: request.id, result: { sessionId: "native-test" } })
  else if (request.method === "session/load") send({ jsonrpc: "2.0", id: request.id, result: {} })
  else if (request.method === "session/prompt") {
    try {
      const credentials = execFileSync("git", ["credential", "fill"], { input: "protocol=https\\nhost=github.com\\n\\n", encoding: "utf8" })
      if (!process.env.GITHUB_TOKEN || process.env.GH_TOKEN !== process.env.GITHUB_TOKEN || !credentials.includes("password=" + process.env.GITHUB_TOKEN)) throw new Error("Missing GitHub credential")
      if (process.env.MOYAI_RUN_ID === "run-github-resume" && !process.env.GITHUB_TOKEN.endsWith("-refreshed")) throw new Error("Stale GitHub credential")
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "native-test", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Git authentication is available." } } } })
      send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } })
    } catch { send({ jsonrpc: "2.0", id: request.id, error: { message: "Harness Git authentication failed" } }) }
  }
})
`, { mode: 0o700 })
      process.env.PATH = `${root}${delimiter}${originalPath || ""}`
      const request = RunnerTurnRequestSchema.parse({
        sessionId: "session-github", runId: "run-github", writerEpoch: 1, prompt: "Use an approved repository.",
        harness: DEFAULT_HARNESSES.find((item) => item.id === "custom"), modelId: "test-model",
        gatewayBaseUrl: "https://gateway.example/v1", gatewayApiKey: "test-gateway-key",
        attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session-github", "x-moyai-run-id": "run-github", "x-moyai-harness-id": "custom" },
        env: { GITHUB_TOKEN: token, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      })
      const events: RunnerStreamEvent[] = []
      await new AcpBridge().runTurn(request, root, new AbortController().signal, (event) => events.push(event))
      assert.ok(events.some((event) => event.type === "complete" && event.text === "Git authentication is available."))
      assert.ok(!JSON.stringify(events).includes(token))
      const resumedEvents: RunnerStreamEvent[] = []
      await new AcpBridge().runTurn({ ...request, runId: "run-github-resume", nativeSessionId: "native-test", env: { ...request.env, GITHUB_TOKEN: `${token}-refreshed` } }, root, new AbortController().signal, (event) => resumedEvents.push(event))
      assert.ok(resumedEvents.some((event) => event.type === "complete" && event.text === "Git authentication is available."))
      assert.ok(!resumedEvents.some((event) => event.type === "native_session"), "resuming loads the existing native session")
      assert.ok(!JSON.stringify(resumedEvents).includes(token))
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
      await rm(root, { recursive: true, force: true })
    }
  })

  it("keeps credentials out of repository config, credential stores, and checkpoints", async () => {
    const root = await mkdtemp(join(tmpdir(), "moyai-github-auth-"))
    const restored = await mkdtemp(join(tmpdir(), "moyai-github-restored-"))
    try {
      const credentialPath = join(root, "stored-credentials")
      const env = withGitHubCredentials({ ...isolatedEnv, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: `store --file=${credentialPath}` }, { GITHUB_TOKEN: token })
      execFileSync("git", ["init", "--quiet", root], { env })
      execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/example/repository.git"], { env })
      execFileSync("git", ["credential", "approve"], { env, input: `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${token}\n\n` })
      await assert.rejects(access(credentialPath))
      const gitConfig = await readFile(join(root, ".git", "config"), "utf8")
      assert.ok(!gitConfig.includes(token))
      assert.match(gitConfig, /url = https:\/\/github.com\/example\/repository.git/)
      const checkpoint = await createWorkspaceBundle(root)
      await extractWorkspaceBundle(restored, checkpoint)
      assert.equal(await readFile(join(restored, ".git", "config"), "utf8"), gitConfig)
      await assert.rejects(access(join(restored, "stored-credentials")))
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(restored, { recursive: true, force: true })
    }
  })
})

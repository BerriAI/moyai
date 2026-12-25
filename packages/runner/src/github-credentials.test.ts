import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { execFile, execFileSync, spawn } from "node:child_process"
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { DEFAULT_HARNESSES, RunnerTurnRequestSchema, Secret, type RunnerStreamEvent } from "@moyai/shared"
import { AcpBridge } from "./acp-bridge.js"
import { GitHubCredentialLease, withGitHubCredentialFile, withGitHubCredentials, withoutGitHubCredentials } from "./github-credentials.js"
import { workspaceRepositories } from "./session-git.js"
import { createWorkspaceBundle, extractWorkspaceBundle } from "./workspace.js"

const token = "github-installation-test-token-not-a-secret"
const isolatedEnv: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" }
delete isolatedEnv.GIT_CONFIG_COUNT

describe("GitHub credentials for a harness turn", () => {
  it("refreshes the credential on the next Git lookup after an active lease expires", async () => {
    const root = await mkdtemp(join(tmpdir(), "moyai-git-refresh-test-"))
    const lease = new GitHubCredentialLease(root)
    let clock = Date.now()
    const initialExpiry = clock + 60_000
    const fresh = token + "-fresh"
    let calls = 0
    try {
      const env = lease.environment(isolatedEnv)
      const fill = () => new Promise<string>((resolve, reject) => {
        const child = execFile("git", ["credential", "fill"], { env, cwd: root }, (error, stdout) =>
          error ? reject(error) : resolve(stdout))
        child.stdin!.end("protocol=https\nhost=github.com\npath=example/repo.git\n\n")
      })
      const turnEnv = { MOYAI_GITHUB_REPO_TOKENS: JSON.stringify({ "example/repo": token }) }
      const refresh = { expiresAt: initialExpiry, now: () => clock, refresh: async (repository: string) => {
        assert.equal(repository, "example/repo")
        return ++calls === 1 ? { token: fresh, expiresAt: clock + 60_000 } : null
      } }
      const begin = lease.begin.bind(lease)
      await Reflect.apply(begin, null, [{ env: turnEnv }, refresh])
      assert.ok((await fill()).includes(`password=${token}\n`))
      clock = initialExpiry + 1
      assert.ok((await fill()).includes(`password=${fresh}\n`), "Git must receive a fresh token after expiry")
      clock += 60_001
      await assert.rejects(fill)
      assert.equal(calls, 2)
    } finally {
      lease.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("pushes a throwaway branch through the Git helper after forced expiry", async () => {
    const root = await mkdtemp(join(tmpdir(), "moyai-push-refresh-test-"))
    const lease = new GitHubCredentialLease(root)
    const remote = join(root, "example", "repo.git")
    const fresh = token + "-fresh"
    let clock = Date.now()
    const expiresAt = clock + 60_000
    let refreshes = 0
    const git = (args: string[], env = isolatedEnv) => execFileSync("git", args, {
      cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    })
    const server = createServer((req, res) => {
      const expected = "Basic " + Buffer.from("x-access-token:" + (clock < expiresAt ? token : fresh)).toString("base64")
      if (req.headers.authorization !== expected) {
        return res.writeHead(401, { "www-authenticate": 'Basic realm="fixture"' }).end()
      }
      const url = new URL(req.url!, "http://localhost")
      const backend = spawn("git", ["http-backend"], { env: {
        ...isolatedEnv, GIT_HTTP_EXPORT_ALL: "1", GIT_PROJECT_ROOT: root, PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers["content-type"], REMOTE_USER: "x-access-token",
      }, stdio: ["pipe", "pipe", "ignore"] })
      req.pipe(backend.stdin)
      backend.stdin.on("error", () => {})
      const chunks: Buffer[] = []
      backend.stdout.on("data", chunk => chunks.push(chunk))
      backend.on("close", status => {
        const output = Buffer.concat(chunks)
        const end = output.indexOf("\r\n\r\n")
        if (status || end === -1) return res.writeHead(500).end()
        for (const header of output.subarray(0, end).toString().split("\r\n")) {
          const split = header.indexOf(": ")
          if (split !== -1) res.setHeader(header.slice(0, split), header.slice(split + 2))
        }
        res.end(output.subarray(end + 4))
      })
    })
    try {
      git(["init", "."])
      git(["init", "--bare", remote])
      git(["-C", remote, "config", "http.receivepack", "true"])
      git(["-C", remote, "config", "http.getanyfile", "false"])
      git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "fixture"])
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
      const address = server.address()
      assert.ok(address && typeof address === "object")
      const origin = `http://127.0.0.1:${address.port}`
      const env = lease.environment(isolatedEnv)
      // Route Git to a local HTTP fixture while using the production helper command.
      for (const key of Object.keys(env)) {
        if (key.startsWith("GIT_CONFIG_KEY_")) env[key] = env[key]?.replace("https://github.com", origin)
      }
      await lease.begin({ env: { MOYAI_GITHUB_REPO_TOKENS: JSON.stringify({ "example/repo": token }) } }, {
        expiresAt, now: () => clock,
        refresh: async repo => {
          assert.equal(repo, "example/repo")
          refreshes++
          return { token: fresh, expiresAt: clock + 60_000 }
        },
      })
      clock = expiresAt + 1
      await new Promise<void>((resolve, reject) => {
        execFile("git", ["push", origin + "/example/repo.git", "HEAD:refs/heads/throwaway-refresh"], { cwd: root, env },
          error => error ? reject(error) : resolve())
      })
      assert.equal(refreshes, 1)
      assert.equal(git(["-C", remote, "rev-parse", "refs/heads/throwaway-refresh"]), git(["rev-parse", "HEAD"]))
    } finally {
      lease.close()
      server.close()
      server.closeAllConnections()
      await rm(root, { recursive: true, force: true })
    }
  })
  it("provides credentials only for HTTPS github.com and preserves unrelated Git configuration", () => {
    const baseEnv = { ...isolatedEnv, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.autocrlf", GIT_CONFIG_VALUE_0: "false" }
    const env = withGitHubCredentials(baseEnv, { env: { GITHUB_TOKEN: token } })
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
    const env = withGitHubCredentials(inherited, { env: { GH_TOKEN: "", GITHUB_TOKEN: "" } })
    assert.equal(env.GH_TOKEN, undefined)
    assert.equal(env.GITHUB_TOKEN, undefined)
    assert.equal(inherited.GITHUB_TOKEN, "stale")
    assert.equal(withGitHubCredentials(inherited, { env: { GH_TOKEN: token } }).GITHUB_TOKEN, token)
  })

  it("matches scoped credentials by GitHub repository and refuses unapproved repositories", async () => {
    const otherToken = `${token}-other`
    const turnEnv = {
      MOYAI_GITHUB_REPO_TOKENS: JSON.stringify({ "approved/first": token, "other-approved/second": otherToken }),
    }
    await withGitHubCredentialFile({ env: turnEnv }, files => {
      const env = withGitHubCredentials(isolatedEnv, { env: turnEnv }, files)
      const fill = (path: string) => execFileSync("git", ["credential", "fill"], {
        env, input: `protocol=https\nhost=github.com\npath=${path}\n\n`, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
      })
      assert.equal(env.GH_TOKEN, undefined)
      assert.match(fill("Approved/First.git"), new RegExp(`password=${token}\\n`))
      assert.match(fill("other-approved/second"), new RegExp(`password=${otherToken}\\n`))
      assert.throws(() => fill("unapproved/first.git"))
      assert.throws(() => fill("approved/unshared.git"))
      return Promise.resolve()
    })
  })

  it("keeps large grants out of the child environment and removes the private credential file", async () => {
    const turnEnv = { MOYAI_GITHUB_REPO_TOKENS: JSON.stringify(Object.fromEntries(
      Array.from({ length: 4000 }, (_, i) => [`approved/repository-${i}`, `${token}-${Math.floor(i / 500)}`]),
    )) }
    assert.ok(Buffer.byteLength(turnEnv.MOYAI_GITHUB_REPO_TOKENS) > 128 * 1024)
    let credentialFile: string | undefined
    await withGitHubCredentialFile({ env: turnEnv }, async files => {
      assert.ok(files?.credentials)
      credentialFile = files.credentials
      assert.equal((await stat(files.credentials)).mode & 0o777, 0o600)
      const env = withGitHubCredentials({ ...isolatedEnv, ...turnEnv }, { env: turnEnv }, files)
      assert.equal(env.MOYAI_GITHUB_REPO_TOKENS, undefined)
      const result = execFileSync("git", ["credential", "fill"], {
        env, input: "protocol=https\nhost=github.com\npath=approved/repository-3999.git\n\n", encoding: "utf8",
      })
      assert.ok(result.includes(`password=${token}-7\n`))
    })
    await assert.rejects(access(credentialFile!), { code: "ENOENT" })
  })

  it("gives cold Hermes an ephemeral GitHub CLI config independent of token environment variables", async () => {
    const root = await mkdtemp(join(tmpdir(), "moyai-hermes-gh-"))
    const originalPath = process.env.PATH
    const bridge = new AcpBridge()
    const configPathFile = join(root, "gh-config-path")
    try {
      await writeFile(join(root, "hermes"), `#!${process.execPath}
const { readFileSync, writeFileSync } = require("node:fs")
const { join } = require("node:path")
const { createInterface } = require("node:readline")
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line)
  if (method === "initialize") send(id, { protocolVersion: 1, agentCapabilities: {} })
  else if (method === "session/new") send(id, { sessionId: "native-hermes" })
  else if (method === "session/set_model") send(id, {})
  else if (method === "session/prompt") {
    try {
      delete process.env.GITHUB_TOKEN
      delete process.env.GH_TOKEN
      const dir = process.env.GH_CONFIG_DIR
      if (!dir || readFileSync(join(dir, "config.yml"), "utf8") !== "version: 1\\n") throw new Error()
      const host = JSON.parse(readFileSync(join(dir, "hosts.yml"), "utf8"))["github.com"]
      if (host.oauth_token !== ${JSON.stringify(token)} || host.users[host.user].oauth_token !== host.oauth_token) throw new Error()
      writeFileSync(${JSON.stringify(configPathFile)}, dir)
      send(id, { stopReason: "end_turn" })
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: "Missing GitHub CLI config" } }) + "\\n")
    }
  }
})
`, { mode: 0o700 })
      process.env.PATH = `${root}${delimiter}${originalPath || ""}`
      const request = RunnerTurnRequestSchema.parse({
        sessionId: "session-hermes", runId: "run-hermes", writerEpoch: 1, prompt: "Use an approved repository.",
        harness: DEFAULT_HARNESSES.find((item) => item.id === "hermes"), modelId: "test-model",
        gatewayBaseUrl: "https://gateway.example/v1", gatewayApiKey: "test-gateway-key",
        attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session-hermes", "x-moyai-run-id": "run-hermes", "x-moyai-harness-id": "hermes" },
        env: { MOYAI_GITHUB_REPO_TOKENS: JSON.stringify({ "approved/first": token }) },
      })
      await bridge.runTurn(request, root, new AbortController().signal, () => {})
      const dir = await readFile(configPathFile, "utf8")
      await assert.rejects(access(join(dir, "hosts.yml")), { code: "ENOENT" })
    } finally {
      await bridge.close()
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
      await rm(root, { recursive: true, force: true })
    }
  })

  it("refreshes ephemeral Git authentication in the actual ACP harness on native session resume", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-github-acp-"))
    const originalPath = process.env.PATH
    try {
      await writeFile(join(root, "moyai-custom-acp"), `#!${process.execPath}
const { createInterface } = require("node:readline")
const { execFileSync } = require("node:child_process")
const send = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n")
let authenticated = false
let selectedModel = null
let promptRequestId = null
const finish = (id) => {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "native-test", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Git authentication is available." } } } })
  send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
}
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line)
  if (request.id === "permission-probe" && request.result) {
    if (process.env.MOYAI_RUN_ID === "persistent-only" && request.result.outcome.outcome === "cancelled") finish(promptRequestId)
    else if (request.result.outcome.optionId !== "once-option") send({ jsonrpc: "2.0", id: promptRequestId, error: { message: "Permission was broader than one-time approval" } })
    else finish(promptRequestId)
  }
  else if (request.method === "initialize") send({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [{ id: "openai-api-key", name: "API key" }] } })
  else if (request.method === "authenticate") {
    authenticated = request.params.methodId === "openai-api-key" && process.env.OPENAI_API_KEY === "test-gateway-key" && process.env.CODEX_API_KEY === process.env.OPENAI_API_KEY
    send({ jsonrpc: "2.0", id: request.id, result: {} })
  }
  else if (request.method === "session/new") send({ jsonrpc: "2.0", id: request.id, result: { sessionId: "native-test" } })
  else if (request.method === "session/load") {
    if (process.env.MOYAI_RUN_ID === "exit-on-load") return process.exit(1)
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "native-test", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Prior replay must not stream." } } } })
    send({ jsonrpc: "2.0", id: request.id, result: {} })
  }
  else if (request.method === "session/set_model") {
    if (process.env.MOYAI_RUN_ID === "exit-on-model") return process.exit(1)
    selectedModel = request.params.modelId
    send({ jsonrpc: "2.0", id: request.id, result: {} })
  }
  else if (request.method === "session/prompt") {
    try {
      if (process.env.MOYAI_RUN_ID.startsWith("refresh-endpoint-")) {
        let refreshed = false
        try {
          const credentials = execFileSync("git", ["credential", "fill"], { input: "protocol=https\\nhost=github.com\\npath=example/repo\\n\\n", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] })
          refreshed = credentials.includes("-refreshed")
        } catch {}
        if (refreshed !== (process.env.MOYAI_RUN_ID === "refresh-endpoint-configured")) throw new Error("Unexpected credential refresh result")
        return finish(request.id)
      }
      if (!authenticated || selectedModel !== process.env.MOYAI_MODEL_ID || selectedModel !== process.env.OPENAI_MODEL || selectedModel !== process.env.ANTHROPIC_MODEL) throw new Error("Missing ACP authentication or model selection")
      const credentials = execFileSync("git", ["credential", "fill"], { input: "protocol=https\\nhost=github.com\\n\\n", encoding: "utf8" })
      if (!process.env.GITHUB_TOKEN || process.env.GH_TOKEN !== process.env.GITHUB_TOKEN || !credentials.includes("password=" + process.env.GITHUB_TOKEN)) throw new Error("Missing GitHub credential")
      if (process.env.MOYAI_RUN_ID === "run-github-resume" && !process.env.GITHUB_TOKEN.endsWith("-refreshed")) throw new Error("Stale GitHub credential")
      if (["persistent-only", "permission-once"].includes(process.env.MOYAI_RUN_ID)) {
        promptRequestId = request.id
        const options = [{ optionId: "always-option", name: "Always", kind: "allow_always" }]
        if (process.env.MOYAI_RUN_ID === "permission-once") options.push({ optionId: "once-option", name: "Once", kind: "allow_once" })
        send({ jsonrpc: "2.0", id: "permission-probe", method: "session/request_permission", params: { sessionId: "native-test", toolCall: { toolCallId: "clone-1", title: "Clone repository" }, options } })
      } else finish(request.id)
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
      await new AcpBridge().runTurn({ ...request, runId: "run-github-resume", modelId: "resumed-model", nativeSessionId: "native-test", env: { ...request.env, GITHUB_TOKEN: `${token}-refreshed` } }, root, new AbortController().signal, (event) => resumedEvents.push(event))
      assert.ok(resumedEvents.some((event) => event.type === "complete" && event.text === "Git authentication is available."))
      assert.ok(!resumedEvents.some((event) => event.type === "native_session"), "resuming loads the existing native session")
      assert.ok(!JSON.stringify(resumedEvents).includes(token))
      assert.ok(!JSON.stringify(resumedEvents).includes("Prior replay"))

      const { MOYAI_INTERNAL_URL: originalInternal, MOYAI_PUBLIC_URL: originalPublic } = process.env
      const requests: string[] = []
      const fetch = t.mock.method(globalThis, "fetch", async (input: URL) => {
        requests.push(input.href)
        return Response.json({ token: token + "-refreshed", expiresAt: Date.now() + 60_000 })
      })
      try {
        const refresh = {
          ...request,
          gitHubRefresh: { capability: new Secret("<CAPABILITY>"), expiresAt: Date.now() - 1, repositories: ["example/repo"] },
        }
        delete process.env.MOYAI_INTERNAL_URL
        delete process.env.MOYAI_PUBLIC_URL
        await new AcpBridge().runTurn({ ...refresh, runId: "refresh-endpoint-unconfigured" }, root, new AbortController().signal, () => {})
        assert.deepEqual(requests, [], "an unconfigured runner must not request refresh")
        process.env.MOYAI_INTERNAL_URL = "https://moyai.example"
        await new AcpBridge().runTurn({ ...refresh, runId: "refresh-endpoint-configured" }, root, new AbortController().signal, () => {})
        assert.deepEqual(requests, ["https://moyai.example/api/internal/github/credential"])
      } finally {
        fetch.mock.restore()
        if (originalInternal === undefined) delete process.env.MOYAI_INTERNAL_URL
        else process.env.MOYAI_INTERNAL_URL = originalInternal
        if (originalPublic === undefined) delete process.env.MOYAI_PUBLIC_URL
        else process.env.MOYAI_PUBLIC_URL = originalPublic
      }

      const permissionBridge = new AcpBridge()
      let approvals = 0
      await permissionBridge.runTurn({ ...request, runId: "permission-once", permissionMode: "ask" }, root, new AbortController().signal, (event) => {
        if (event.type === "approval_request") {
          approvals++
          queueMicrotask(() => permissionBridge.resolveApproval(event.approvalId, true))
        }
      })
      assert.equal(approvals, 1)
      await permissionBridge.runTurn({ ...request, runId: "persistent-only", permissionMode: "ask" }, root, new AbortController().signal, event => {
        if (event.type === "approval_request") {
          approvals++
          permissionBridge.resolveApproval(event.approvalId, true)
        }
      })
      assert.equal(approvals, 1, "a persistent-only grant cannot be presented as one-time consent")

      for (const runId of ["exit-on-load", "exit-on-model"]) {
        let timer: NodeJS.Timeout | undefined
        try {
          await assert.rejects(Promise.race([
            new AcpBridge().runTurn({ ...request, runId, nativeSessionId: "native-test" }, root, new AbortController().signal, () => {}),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Adapter exit handling timed out")), 2000) }),
          ]), /is not running/)
        } finally { clearTimeout(timer) }
      }
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
      await rm(root, { recursive: true, force: true })
    }
  })

  it("accepts Git refresh grants without an endpoint and ignores a supplied endpoint", () => {
    const grant = { capability: "<CAPABILITY>", expiresAt: Date.now(), repositories: ["example/repo"] }
    const schema = RunnerTurnRequestSchema.shape.gitHubRefresh
    const wire = (value: unknown) => schema.encode(schema.parse(value))
    assert.deepEqual(wire(grant), grant)
    assert.deepEqual(wire({ ...grant, url: "https://moyai.example/api/internal/github/credential" }), grant)
  })

  it("keeps credentials out of repository config, credential stores, and checkpoints", async () => {
    const root = await mkdtemp(join(tmpdir(), "moyai-github-auth-"))
    const restored = await mkdtemp(join(tmpdir(), "moyai-github-restored-"))
    try {
      const credentialPath = join(root, "stored-credentials")
      const env = withGitHubCredentials({ ...isolatedEnv, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: `store --file=${credentialPath}` }, { env: { GITHUB_TOKEN: token } })
      execFileSync("git", ["init", "--quiet", root], { env })
      execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/example/repository.git"], { env })
      execFileSync("git", ["credential", "approve"], { env, input: `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${token}\n\n` })
      await assert.rejects(access(credentialPath))
      const gitConfig = await readFile(join(root, ".git", "config"), "utf8")
      assert.ok(!gitConfig.includes(token))
      assert.match(gitConfig, /url = https:\/\/github.com\/example\/repository.git/)
      await createWorkspaceBundle(root, [], checkpoint => extractWorkspaceBundle(restored, checkpoint))
      assert.equal(await readFile(join(restored, ".git", "config"), "utf8"), gitConfig)
      await assert.rejects(access(join(restored, "stored-credentials")))
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(restored, { recursive: true, force: true })
    }
  })
})

describe("Sandbox Git identity", () => {
  const identity = { name: "moyai-test[bot]", email: "424242+moyai-test[bot]@users.noreply.github.com" }
  const grantedIdent = `${identity.name} <${identity.email}>`
  const imageConfig = "[user]\n\tname = Image Default\n\temail = image@example.test\n[core]\n\tautocrlf = false\n"

  async function identityFreeHome() {
    const home = await mkdtemp(join(tmpdir(), "moyai-identity-home-"))
    const env: NodeJS.ProcessEnv = { ...isolatedEnv, HOME: home }
    for (const key of ["GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME", "EMAIL",
      "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete env[key]
    return { home, env }
  }

  async function initRepo(env: NodeJS.ProcessEnv) {
    const repo = await mkdtemp(join(tmpdir(), "moyai-identity-repo-"))
    execFileSync("git", ["init", "--quiet"], { cwd: repo, env })
    return repo
  }

  function commit(repo: string, env: NodeJS.ProcessEnv, message: string) {
    execFileSync("git", ["commit", "--allow-empty", "-m", message], { cwd: repo, env, stdio: ["pipe", "pipe", "pipe"] })
    return execFileSync("git", ["log", "-1", "--format=%an <%ae>|%cn <%ce>"], { cwd: repo, env, encoding: "utf8" }).trim()
  }

  it("commits in a leased ACP session as the granted identity without mutating global configuration", async () => {
    const { home, env: base } = await identityFreeHome()
    await writeFile(join(home, ".gitconfig"), imageConfig)
    const lease = new GitHubCredentialLease(home)
    let repo: string | undefined
    try {
      const env = lease.environment(base)
      lease.begin({ env: { GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) } })
      repo = await initRepo(env)
      assert.equal(commit(repo, env, "granted"), `${grantedIdent}|${grantedIdent}`)
      assert.equal(execFileSync("git", ["config", "--get", "core.autocrlf"], { cwd: repo, env, encoding: "utf8" }).trim(), "false",
        "image-wide Git settings still apply beneath the granted identity")
      execFileSync("git", ["config", "user.name", "Explicit Override"], { cwd: repo, env })
      execFileSync("git", ["config", "user.email", "explicit@example.test"], { cwd: repo, env })
      execFileSync("git", ["config", "author.name", "Repository Author"], { cwd: repo, env })
      execFileSync("git", ["config", "committer.email", "repository-committer@example.test"], { cwd: repo, env })
      assert.equal(commit(repo, env, "grant over repository"), `${grantedIdent}|${grantedIdent}`)
      assert.equal(await readFile(join(home, ".gitconfig"), "utf8"), imageConfig, "the grant never mutates global configuration")
      lease.end()
      lease.begin({ env: { GITHUB_TOKEN: token } })
      assert.equal(commit(repo, env, "repository without grant"),
        "Repository Author <explicit@example.test>|Explicit Override <repository-committer@example.test>")
      execFileSync("git", ["config", "--unset", "author.name"], { cwd: repo, env })
      execFileSync("git", ["config", "--unset", "committer.email"], { cwd: repo, env })
      execFileSync("git", ["config", "--unset", "user.name"], { cwd: repo, env })
      execFileSync("git", ["config", "--unset", "user.email"], { cwd: repo, env })
      assert.equal(commit(repo, env, "image"), "Image Default <image@example.test>|Image Default <image@example.test>",
        "a turn without an identity grant does not keep the previous turn's identity")
    } finally {
      lease.close()
      if (repo) await rm(repo, { recursive: true, force: true })
      await rm(home, { recursive: true, force: true })
    }
  })

  it("commits as each provider's own account, chosen by the checkout's remote", async () => {
    const { home, env: base } = await identityFreeHome()
    const lease = new GitHubCredentialLease(home)
    const repos: string[] = []
    const checkout = async (env: NodeJS.ProcessEnv, remote: string) => {
      const repo = await initRepo(env)
      repos.push(repo)
      execFileSync("git", ["remote", "add", "origin", remote], { cwd: repo, env })
      return repo
    }
    try {
      const env = lease.environment(base)
      const relay = (identities?: Record<string, unknown>) => ({
        baseUrl: "https://moyai.example/api/internal/git/", token: new Secret("relay-token"), hosts: ["gitlab.example.com"], identities,
      })
      const gitlab = "alice <7-alice@users.noreply.gitlab.example.com>"
      const identities = { "gitlab.example.com": { name: "alice", email: "7-alice@users.noreply.gitlab.example.com" } }
      lease.begin({ env: { MOYAI_GIT_COMMITTER: JSON.stringify(identity) }, gitRelay: relay(identities) })
      const onGitLab = await checkout(env, "https://gitlab.example.com/group/sub/api.git")
      const onGitHub = await checkout(env, "https://github.com/org/repo.git")
      assert.equal(commit(onGitLab, env, "gitlab"), `${gitlab}|${gitlab}`)
      assert.equal(commit(onGitHub, env, "github"), `${grantedIdent}|${grantedIdent}`)
      lease.end()
      lease.begin({ env: { MOYAI_GIT_COMMITTER: JSON.stringify(identity) }, gitRelay: relay() })
      assert.equal(commit(onGitLab, env, "no gitlab identity"), `${grantedIdent}|${grantedIdent}`, "the previous turn's identity is gone")
    } finally {
      lease.close()
      for (const repo of repos) await rm(repo, { recursive: true, force: true })
      await rm(home, { recursive: true, force: true })
    }
  })

  it("restores the inherited configuration when the lease turn ends or a grant fails", async () => {
    const { home, env: base } = await identityFreeHome()
    await writeFile(join(home, ".gitconfig"), imageConfig)
    const imageIdent = "Image Default <image@example.test>|Image Default <image@example.test>"
    const lease = new GitHubCredentialLease(home)
    let repo: string | undefined
    try {
      const env = lease.environment(base)
      repo = await initRepo(env)
      lease.begin({ env: { GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) } })
      assert.equal(commit(repo, env, "granted"), `${grantedIdent}|${grantedIdent}`)
      lease.end()
      assert.equal(commit(repo, env, "idle"), imageIdent, "an expired lease does not keep the previous grant's identity")
      lease.begin({ env: { GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) } })
      assert.throws(() => lease.begin({ env: { MOYAI_GITHUB_REPO_TOKENS: "{}", MOYAI_GIT_COMMITTER: JSON.stringify(identity) } }))
      assert.equal(commit(repo, env, "failed"), imageIdent, "a failed grant applies neither its own nor the previous identity")
      lease.close()
      lease.end()
    } finally {
      lease.close()
      if (repo) await rm(repo, { recursive: true, force: true })
      await rm(home, { recursive: true, force: true })
    }
  })

  it("preserves Git settings saved during a warm ACP session across turn boundaries", async () => {
    const { home, env: base } = await identityFreeHome()
    await writeFile(join(home, ".gitconfig"), imageConfig)
    const lease = new GitHubCredentialLease(home)
    let repo: string | undefined
    try {
      const env = lease.environment(base)
      repo = await initRepo(env)
      const turnEnv = { GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) }
      lease.begin({ env: turnEnv })
      execFileSync("git", ["config", "--global", "core.editor", "session-editor"], { cwd: repo, env })
      execFileSync("git", ["config", "--global", "user.email", "saved@example.test"], { cwd: repo, env })
      lease.end()
      lease.begin({ env: turnEnv })
      assert.equal(execFileSync("git", ["config", "--get", "core.editor"], { cwd: repo, env, encoding: "utf8" }).trim(),
        "session-editor", "a setting saved during one turn is still saved in the next turn")
      assert.equal(commit(repo, env, "grant over session settings"), `${grantedIdent}|${grantedIdent}`)
      lease.end()
      const saved = "Image Default <saved@example.test>"
      assert.equal(commit(repo, env, "saved without grant"), `${saved}|${saved}`)
      assert.equal(execFileSync("git", ["config", "--get", "core.editor"], { cwd: repo, env, encoding: "utf8" }).trim(),
        "session-editor", "ending a turn removes only the granted identity, not saved settings")
      assert.equal(await readFile(join(home, ".gitconfig"), "utf8"), imageConfig,
        "settings saved in the session never mutate the inherited global file")
    } finally {
      lease.close()
      if (repo) await rm(repo, { recursive: true, force: true })
      await rm(home, { recursive: true, force: true })
    }
  })

  it("preserves workspace Git settings across lease replacement and checkpoint restore without saving the grant", async t => {
    const { home, env: base } = await identityFreeHome()
    const workspace = await mkdtemp(join(tmpdir(), "moyai-git-workspace-"))
    const restored = await mkdtemp(join(tmpdir(), "moyai-git-restored-"))
    const repo = await initRepo(base)
    t.after(async () => {
      await Promise.all([home, workspace, restored, repo].map(path => rm(path, { recursive: true, force: true })))
    })
    await writeFile(join(home, ".gitconfig"), imageConfig)
    const lease = new GitHubCredentialLease(workspace)
    let configPath: string
    try {
      const env = lease.environment(base)
      configPath = env.GIT_CONFIG_GLOBAL!
      lease.begin({ env: { GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) } })
      execFileSync("git", ["config", "--global", "core.editor", "restored-editor"], { cwd: repo, env })
      const config = await readFile(configPath, "utf8")
      assert.match(config, /restored-editor/)
      assert.ok(!config.includes(token) && !config.includes(identity.email))
      await createWorkspaceBundle(workspace, [], bundle => extractWorkspaceBundle(restored, bundle))
    } finally {
      lease.close()
    }
    await access(configPath)
    for (const root of [workspace, restored]) {
      const replacement = new GitHubCredentialLease(root)
      try {
        const env = replacement.environment(base)
        assert.equal(execFileSync("git", ["config", "--global", "--get", "core.editor"], {
          cwd: repo, env, encoding: "utf8",
        }).trim(), "restored-editor")
        assert.equal(commit(repo, env, "without previous grant"), "Image Default <image@example.test>|Image Default <image@example.test>")
        assert.throws(() => execFileSync("git", ["credential", "fill"], {
          env, input: "protocol=https\nhost=github.com\npath=example/repo.git\n\n", stdio: ["pipe", "pipe", "pipe"],
        }))
      } finally {
        replacement.close()
      }
    }
  })

  it("keeps saved global Git settings out of workspace-root checkout status and staging", async t => {
    const { home, env: base } = await identityFreeHome()
    const workspace = await initRepo(base)
    t.after(async () => {
      await Promise.all([home, workspace].map(path => rm(path, { recursive: true, force: true })))
    })
    await writeFile(join(home, ".gitconfig"), imageConfig)
    execFileSync("git", ["remote", "add", "origin", "https://github.com/example/repo.git"], { cwd: workspace, env: base })
    const lease = new GitHubCredentialLease(workspace)
    try {
      const env = lease.environment(base)
      commit(workspace, env, "initial")
      execFileSync("git", ["config", "--global", "core.editor", "session-editor"], { cwd: workspace, env })
      const status = await workspaceRepositories(workspace, ".")
      assert.equal(status.repositories.length, 1)
      assert.equal(status.repositories[0].dirty, false)
      execFileSync("git", ["add", "-A"], { cwd: workspace, env })
      assert.equal(execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: workspace, env, encoding: "utf8" }), "")
    } finally {
      lease.close()
    }
  })

  it("sets up the lease when the workspace holds an empty .git directory instead of a checkout", async t => {
    const { home, env: base } = await identityFreeHome()
    const workspace = await mkdtemp(join(tmpdir(), "moyai-git-nonrepo-"))
    await mkdir(join(workspace, ".git"))
    const lease = new GitHubCredentialLease(workspace)
    let repo: string | undefined
    t.after(async () => {
      lease.close()
      await Promise.all([home, workspace, ...(repo ? [repo] : [])].map(path => rm(path, { recursive: true, force: true })))
    })
    const env = lease.environment(base)
    lease.begin({ env: { GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) } })
    repo = await initRepo(env)
    assert.equal(commit(repo, env, "granted"), `${grantedIdent}|${grantedIdent}`,
      "invalid workspace Git metadata does not block the turn's Git environment")
    assert.deepEqual(await readdir(join(workspace, ".git")), [], "the invalid metadata is left untouched")
  })

  it("starts the next turn when an empty .git directory appears after environment setup", async t => {
    const { home, env: base } = await identityFreeHome()
    const workspace = await mkdtemp(join(tmpdir(), "moyai-git-nonrepo-late-"))
    const lease = new GitHubCredentialLease(workspace)
    let repo: string | undefined
    t.after(async () => {
      lease.close()
      await Promise.all([home, workspace, ...(repo ? [repo] : [])].map(path => rm(path, { recursive: true, force: true })))
    })
    const env = lease.environment(base)
    const turnEnv = { GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) }
    lease.begin({ env: turnEnv })
    repo = await initRepo(env)
    assert.equal(commit(repo, env, "first turn"), `${grantedIdent}|${grantedIdent}`)
    lease.end()
    await mkdir(join(workspace, ".git"))
    lease.begin({ env: turnEnv })
    assert.equal(commit(repo, env, "next turn"), `${grantedIdent}|${grantedIdent}`,
      "a later-appearing empty .git does not block the next turn")
    assert.deepEqual(await readdir(join(workspace, ".git")), [], "the invalid metadata is left untouched")
  })

  it("keeps explicit XDG Git configuration in the inherited chain", async () => {
    const { home, env: base } = await identityFreeHome()
    const xdg = join(home, "xdg")
    await mkdir(join(xdg, "git"), { recursive: true })
    await writeFile(join(xdg, "git", "config"), "[user]\n\tname = Xdg Default\n\temail = xdg@example.test\n")
    base.XDG_CONFIG_HOME = xdg
    const lease = new GitHubCredentialLease(home)
    let repo: string | undefined
    try {
      const env = lease.environment(base)
      lease.begin({ env: { GITHUB_TOKEN: token } })
      repo = await initRepo(env)
      assert.equal(commit(repo, env, "xdg"), "Xdg Default <xdg@example.test>|Xdg Default <xdg@example.test>")
      lease.begin({ env: { GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) } })
      assert.equal(commit(repo, env, "granted"), `${grantedIdent}|${grantedIdent}`,
        "the granted identity replaces a baked-in default identity")
    } finally {
      lease.close()
      if (repo) await rm(repo, { recursive: true, force: true })
      await rm(home, { recursive: true, force: true })
    }
  })

  it("writes the identity for a turn-scoped harness and discards it with the turn", async () => {
    const { home, env: base } = await identityFreeHome()
    const turnEnv = { GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) }
    let gitConfigFile: string | undefined
    let repo: string | undefined
    try {
      await withGitHubCredentialFile({ env: turnEnv }, async files => {
        assert.ok(files?.gitConfig, "expected a turn-scoped Git identity file")
        gitConfigFile = files.gitConfig
        const env = withGitHubCredentials({ ...base, ...turnEnv }, { env: turnEnv }, files)
        assert.equal(env.MOYAI_GIT_COMMITTER, undefined)
        repo = await initRepo(env)
        execFileSync("git", ["config", "author.email", "repository-author@example.test"], { cwd: repo, env })
        assert.equal(commit(repo, env, "granted"), `${grantedIdent}|${grantedIdent}`)
      })
      await assert.rejects(access(gitConfigFile!), { code: "ENOENT" })
    } finally {
      if (repo) await rm(repo, { recursive: true, force: true })
      await rm(home, { recursive: true, force: true })
    }
  })

  it("preserves Git settings saved by a turn-scoped harness for later turns of the same session", async () => {
    const { home, env: base } = await identityFreeHome()
    await writeFile(join(home, ".gitconfig"), imageConfig)
    const turnEnv = { GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) }
    let repo: string | undefined
    try {
      await withGitHubCredentialFile({ env: turnEnv }, async files => {
        const env = withGitHubCredentials({ ...base, ...turnEnv }, { env: turnEnv }, files)
        repo = await initRepo(env)
        execFileSync("git", ["config", "--global", "core.editor", "turn-editor"], { cwd: repo, env })
        execFileSync("git", ["config", "--global", "committer.name", "Saved Committer"], { cwd: repo, env })
        assert.equal(commit(repo, env, "granted"), `${grantedIdent}|${grantedIdent}`)
      }, home)
      await withGitHubCredentialFile({ env: turnEnv }, async files => {
        const env = withGitHubCredentials({ ...base, ...turnEnv }, { env: turnEnv }, files)
        assert.equal(execFileSync("git", ["config", "--get", "core.editor"], { cwd: repo!, env, encoding: "utf8" }).trim(),
          "turn-editor", "a setting saved in one turn-scoped turn is still saved in the next turn")
        assert.equal(commit(repo!, env, "next"), `${grantedIdent}|${grantedIdent}`,
          "the granted identity still applies in the next turn")
      }, home)
      const credentialOnly = { GITHUB_TOKEN: token }
      await withGitHubCredentialFile({ env: credentialOnly }, async files => {
        const env = withGitHubCredentials(base, { env: credentialOnly }, files)
        assert.equal(commit(repo!, env, "without grant"),
          "Image Default <image@example.test>|Saved Committer <image@example.test>")
      }, home)
      assert.equal(await readFile(join(home, ".gitconfig"), "utf8"), imageConfig,
        "settings saved in the session never mutate the inherited global file")
    } finally {
      if (repo) await rm(repo, { recursive: true, force: true })
      await rm(home, { recursive: true, force: true })
    }
  })

  it("ignores a malformed identity grant instead of configuring Git", async () => {
    const { home, env: base } = await identityFreeHome()
    const lease = new GitHubCredentialLease(home)
    let repo: string | undefined
    try {
      const env = lease.environment(base)
      repo = await initRepo(env)
      for (const value of ["{", JSON.stringify({ name: "a\nb", email: "a@example.test" }),
        JSON.stringify({ name: "a <b>", email: "a@example.test" }), JSON.stringify({ name: "ok", email: "not an email" })]) {
        lease.begin({ env: { GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: value } })
        assert.throws(() => commit(repo!, env, "invalid"))
      }
    } finally {
      lease.close()
      if (repo) await rm(repo, { recursive: true, force: true })
      await rm(home, { recursive: true, force: true })
    }
  })

  it("keeps the identity grant out of recycled runner environments", () => {
    const env = withoutGitHubCredentials({ ...isolatedEnv, MOYAI_GIT_COMMITTER: JSON.stringify(identity), GITHUB_TOKEN: token })
    assert.equal(env.MOYAI_GIT_COMMITTER, undefined)
    assert.equal(env.GITHUB_TOKEN, undefined)
  })
})

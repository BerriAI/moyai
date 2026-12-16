import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { execFileSync } from "node:child_process"
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { DEFAULT_HARNESSES, RunnerTurnRequestSchema, type RunnerStreamEvent } from "@moyai/shared"
import { AcpBridge } from "./acp-bridge.js"
import { GitHubCredentialLease, refreshGitHubCredentialFile, withGitHubCredentialFile, withGitHubCredentials, withoutGitHubCredentials } from "./github-credentials.js"
import { workspaceRepositories } from "./session-git.js"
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

  it("matches scoped credentials by GitHub repository and refuses unapproved repositories", async () => {
    const otherToken = `${token}-other`
    const turnEnv = {
      MOYAI_GITHUB_REPO_TOKENS: JSON.stringify({ "approved/first": token, "other-approved/second": otherToken }),
    }
    await withGitHubCredentialFile(turnEnv, files => {
      const env = withGitHubCredentials(isolatedEnv, turnEnv, files)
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
    await withGitHubCredentialFile(turnEnv, async files => {
      assert.ok(files?.credentials)
      credentialFile = files.credentials
      assert.equal((await stat(files.credentials)).mode & 0o777, 0o600)
      const env = withGitHubCredentials({ ...isolatedEnv, ...turnEnv }, turnEnv, files)
      assert.equal(env.MOYAI_GITHUB_REPO_TOKENS, undefined)
      const result = execFileSync("git", ["credential", "fill"], {
        env, input: "protocol=https\nhost=github.com\npath=approved/repository-3999.git\n\n", encoding: "utf8",
      })
      assert.ok(result.includes(`password=${token}-7\n`))
    })
    await assert.rejects(access(credentialFile!), { code: "ENOENT" })
  })

  it("hands running git processes freshly minted scoped tokens without an environment change", async () => {
    const freshToken = `${token}-rotated`
    const turnEnv = { MOYAI_GITHUB_REPO_TOKENS: JSON.stringify({ "approved/first": token }) }
    await withGitHubCredentialFile(turnEnv, files => {
      assert.ok(files?.credentials)
      const env = withGitHubCredentials(isolatedEnv, turnEnv, files)
      const fill = () => execFileSync("git", ["credential", "fill"], {
        env, input: "protocol=https\nhost=github.com\npath=approved/first.git\n\n", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
      })
      assert.match(fill(), new RegExp(`password=${token}\\n`))
      refreshGitHubCredentialFile(files.credentials, { MOYAI_GITHUB_REPO_TOKENS: JSON.stringify({ "approved/first": freshToken }) })
      assert.match(fill(), new RegExp(`password=${freshToken}\\n`))
      assert.throws(() => refreshGitHubCredentialFile(files!.credentials!, { MOYAI_GITHUB_REPO_TOKENS: "not json" }))
      assert.throws(() => refreshGitHubCredentialFile(files!.credentials!, {}))
      assert.throws(() => refreshGitHubCredentialFile(files!.credentials!,
        { MOYAI_GITHUB_REPO_TOKENS: JSON.stringify({ "approved/first": "with\nnewline" }) }))
      assert.match(fill(), new RegExp(`password=${freshToken}\\n`), "a rejected refresh leaves the live grant intact")
      return Promise.resolve()
    })
  })

  it("refreshes ephemeral Git authentication in the actual ACP harness on native session resume", async () => {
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

      const permissionBridge = new AcpBridge()
      let approvals = 0
      await permissionBridge.runTurn({ ...request, runId: "permission-once" }, root, new AbortController().signal, (event) => {
        if (event.type === "approval_request") {
          approvals++
          queueMicrotask(() => permissionBridge.resolveApproval(event.approvalId, true))
        }
      })
      assert.equal(approvals, 1)
      await permissionBridge.runTurn({ ...request, runId: "persistent-only" }, root, new AbortController().signal, event => {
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
      lease.begin({ GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) })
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
      lease.begin({ GITHUB_TOKEN: token })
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

  it("swaps freshly minted tokens into a leased session mid-turn without touching the identity grant", async () => {
    const { home, env: base } = await identityFreeHome()
    const freshToken = `${token}-rotated`
    const lease = new GitHubCredentialLease(home)
    let repo: string | undefined
    try {
      const env = lease.environment(base)
      lease.begin({
        MOYAI_GITHUB_REPO_TOKENS: JSON.stringify({ "approved/first": token }),
        MOYAI_GIT_COMMITTER: JSON.stringify(identity),
      })
      const fill = () => execFileSync("git", ["credential", "fill"], {
        env, input: "protocol=https\nhost=github.com\npath=approved/first.git\n\n", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
      })
      assert.match(fill(), new RegExp(`password=${token}\\n`))
      lease.refresh({ MOYAI_GITHUB_REPO_TOKENS: JSON.stringify({ "approved/first": freshToken }) })
      assert.match(fill(), new RegExp(`password=${freshToken}\\n`), "running git processes read the fresh token")
      const hosts = JSON.parse(await readFile(join(env.GH_CONFIG_DIR!, "hosts.yml"), "utf8")) as Record<string, { oauth_token: string }>
      assert.equal(hosts["github.com"]!.oauth_token, freshToken, "gh reads the fresh token on its next invocation")
      repo = await initRepo(env)
      assert.equal(commit(repo, env, "after refresh"), `${grantedIdent}|${grantedIdent}`,
        "the refresh keeps the turn's identity grant")
      assert.throws(() => lease.refresh({}))
      assert.match(fill(), new RegExp(`password=${freshToken}\\n`), "a rejected refresh leaves the live grant intact")
    } finally {
      lease.close()
      if (repo) await rm(repo, { recursive: true, force: true })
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
      lease.begin({ GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) })
      assert.equal(commit(repo, env, "granted"), `${grantedIdent}|${grantedIdent}`)
      lease.end()
      assert.equal(commit(repo, env, "idle"), imageIdent, "an expired lease does not keep the previous grant's identity")
      lease.begin({ GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) })
      assert.throws(() => lease.begin({ MOYAI_GITHUB_REPO_TOKENS: "{}", MOYAI_GIT_COMMITTER: JSON.stringify(identity) }))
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
      lease.begin(turnEnv)
      execFileSync("git", ["config", "--global", "core.editor", "session-editor"], { cwd: repo, env })
      execFileSync("git", ["config", "--global", "user.email", "saved@example.test"], { cwd: repo, env })
      lease.end()
      lease.begin(turnEnv)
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
      lease.begin({ GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) })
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
    lease.begin({ GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) })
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
    lease.begin(turnEnv)
    repo = await initRepo(env)
    assert.equal(commit(repo, env, "first turn"), `${grantedIdent}|${grantedIdent}`)
    lease.end()
    await mkdir(join(workspace, ".git"))
    lease.begin(turnEnv)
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
      lease.begin({ GITHUB_TOKEN: token })
      repo = await initRepo(env)
      assert.equal(commit(repo, env, "xdg"), "Xdg Default <xdg@example.test>|Xdg Default <xdg@example.test>")
      lease.begin({ GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: JSON.stringify(identity) })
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
      await withGitHubCredentialFile(turnEnv, async files => {
        assert.ok(files?.gitConfig, "expected a turn-scoped Git identity file")
        gitConfigFile = files.gitConfig
        const env = withGitHubCredentials({ ...base, ...turnEnv }, turnEnv, files)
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
      await withGitHubCredentialFile(turnEnv, async files => {
        const env = withGitHubCredentials({ ...base, ...turnEnv }, turnEnv, files)
        repo = await initRepo(env)
        execFileSync("git", ["config", "--global", "core.editor", "turn-editor"], { cwd: repo, env })
        execFileSync("git", ["config", "--global", "committer.name", "Saved Committer"], { cwd: repo, env })
        assert.equal(commit(repo, env, "granted"), `${grantedIdent}|${grantedIdent}`)
      }, home)
      await withGitHubCredentialFile(turnEnv, async files => {
        const env = withGitHubCredentials({ ...base, ...turnEnv }, turnEnv, files)
        assert.equal(execFileSync("git", ["config", "--get", "core.editor"], { cwd: repo!, env, encoding: "utf8" }).trim(),
          "turn-editor", "a setting saved in one turn-scoped turn is still saved in the next turn")
        assert.equal(commit(repo!, env, "next"), `${grantedIdent}|${grantedIdent}`,
          "the granted identity still applies in the next turn")
      }, home)
      const credentialOnly = { GITHUB_TOKEN: token }
      await withGitHubCredentialFile(credentialOnly, async files => {
        const env = withGitHubCredentials(base, credentialOnly, files)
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
        lease.begin({ GITHUB_TOKEN: token, MOYAI_GIT_COMMITTER: value })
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

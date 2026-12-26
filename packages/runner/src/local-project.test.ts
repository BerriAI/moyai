import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto"
import { chmod, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { describe, it, type TestContext } from "node:test"
import { DEFAULT_HARNESSES } from "@moyai/shared"
import { createRunnerApp } from "./index.js"
import { backgroundWaitInstructions } from "./background-wait.js"
import { replaceWorkspaceFile, resolveProject, RUNNER_ACCESS_KEY_HEADER, shareLocation, WORKSPACE_MARKER } from "./local-project.js"

const accessKey = "test-access-key"
const headers = { [RUNNER_ACCESS_KEY_HEADER]: accessKey }

/** Every path in a folder with its content, so a test can prove nothing changed. */
async function snapshot(root: string): Promise<Record<string, string>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  return Object.fromEntries(await Promise.all(entries.map(async entry => {
    const path = join(entry.parentPath, entry.name)
    if (entry.isDirectory()) return [path, "dir"]
    if (entry.isSymbolicLink()) return [path, "link:" + await readlink(path)]
    return [path, createHash("sha256").update(await readFile(path)).digest("hex")]
  })))
}

async function setup(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moyai-local-")))
  const project = join(root, "project"), workspace = join(root, "state", "session")
  await mkdir(join(project, "src"), { recursive: true })
  await writeFile(join(project, "src", "cart.js"), "export {}\n")
  await writeFile(join(project, ".env"), "SECRET=1\n")
  await writeFile(join(project, "notes.txt"), "not committed\n")
  await symlink("src", join(project, "link"))
  execFileSync("git", ["init", "-q"], { cwd: project })
  execFileSync("git", ["remote", "add", "origin", "https://github.com/example/shop.git"], { cwd: project })
  const keys = generateKeyPairSync("ed25519")
  const app = createRunnerApp({
    projectDir: project, workspaceDir: workspace, accessKey,
    bindPublicKey: keys.publicKey.export({ format: "pem", type: "spki" }).toString(),
  })
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }) })
  const reset = async (action: "bind" | "release", sessionId: string) => {
    const { challenge } = (await app.inject({ url: "/reset/challenge", headers })).json()
    const payload = JSON.stringify({ challenge, nonce: randomUUID(), expiresAt: Date.now() + 10_000, action, sessionId, origins: [] })
    return app.inject({ method: "POST", url: "/reset", headers, payload: { payload, signature: sign(null, Buffer.from(payload), keys.privateKey).toString("base64url") } })
  }
  return { root, project, workspace, app, reset }
}

const turn = (extra: object = {}) => ({
  sessionId: "session", runId: randomUUID(), writerEpoch: 1, prompt: "where are you", modelId: "model",
  harness: { ...DEFAULT_HARNESSES[0], id: "custom", command: "moyai-custom-acp", args: [] },
  gatewayBaseUrl: "https://gateway.example", gatewayApiKey: "",
  attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "custom" },
  ...extra,
})

describe("a runner on a person's own computer", () => {
  it("leaves the project untouched through bind, release, rebind and shutdown", async t => {
    const { project, workspace, app, reset } = await setup(t)
    const before = await snapshot(project)
    for (const session of ["first", "second"]) {
      assert.equal((await reset("bind", session)).statusCode, 200)
      await writeFile(join(workspace, "leftover.txt"), "from this session")
      // Emptying the workspace must remove a link to the project, not follow it.
      await symlink(project, join(workspace, "project-link"))
      assert.equal((await reset("release", session)).statusCode, 200)
      assert.deepEqual(await readdir(workspace), [WORKSPACE_MARKER])
    }
    await app.close()
    assert.deepEqual(await snapshot(project), before)
  })

  it("never empties a folder its workspace was linked to", async t => {
    const { project, workspace, app, reset } = await setup(t)
    await reset("bind", "session")
    // A copied marker makes the person's folder look like the runner's own.
    await writeFile(join(project, "src", WORKSPACE_MARKER), "")
    await mkdir(join(project, "session"))
    await writeFile(join(project, "session", WORKSPACE_MARKER), "")
    await writeFile(join(project, "session", "mine.txt"), "mine")
    const before = await snapshot(project)
    // The folder itself, then the one above it. The workspace's own name leads into the project either way.
    for (const [path, target] of [[workspace, join(project, "src")], [dirname(workspace), project]] as const) {
      await rename(path, path + "-moved")
      await symlink(target, path)
      for (const action of ["release", "bind"] as const) assert.notEqual((await reset(action, "session")).statusCode, 200, path)
      const response = await app.inject({ method: "POST", url: "/turns", headers, payload: turn() })
      assert.doesNotMatch(response.body, /"type":"complete"/)
      assert.deepEqual(await snapshot(project), before, path)
      await rm(path)
      await rename(path + "-moved", path)
    }
  })

  it("refuses to upload or restore anything", async t => {
    const { project, app, reset } = await setup(t)
    await reset("bind", "session")
    const before = await snapshot(project)
    const binding = { sessionId: "session", writerEpoch: 1 }
    // Nothing listens on this address, so reaching the network would fail with a different error.
    const url = "http://127.0.0.1:1/checkpoint"
    for (const [path, payload] of [
      ["/checkpoint", { ...binding, uploadUrl: url }], ["/restore", { ...binding, downloadUrl: url }], ["/turns", turn({ restoreUrl: url })],
    ] as const) {
      const response = await app.inject({ method: "POST", url: path, headers, payload })
      assert.equal(response.statusCode, 409, path)
      assert.match(response.json().error, /stay on the computer/, path)
    }
    assert.deepEqual(await snapshot(project), before)
  })

  it("starts the harness in the project and keeps Moyai's files and settings out of it", async t => {
    const { root, project, workspace, app, reset } = await setup(t)
    const bin = join(root, "bin"), log = join(root, "cwd.json")
    await mkdir(bin)
    await writeFile(join(bin, "moyai-custom-acp"), `#!${process.execPath}
const fs = require("node:fs")
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: process.cwd() }))
let prompt
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: {} }
    : method === "session/new" ? { sessionId: "native" } : { stopReason: "end_turn" }
  if (method === "session/new" || method === "session/prompt") {
    const seen = JSON.parse(fs.readFileSync(${JSON.stringify(log)}, "utf8"))
    fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ ...seen, ...(method === "session/new" ? { session: params.cwd } : { prompt: params.prompt[0].text }) }))
  }
  if (method === "session/prompt") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update",
    params: { sessionId: "native", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } }) + "\\n")
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")
})
`)
    await chmod(join(bin, "moyai-custom-acp"), 0o755)
    const path = process.env.PATH
    process.env.PATH = bin + delimiter + path
    t.after(() => { process.env.PATH = path })
    await reset("bind", "session")
    const before = await snapshot(project)
    const response = await app.inject({ method: "POST", url: "/turns", headers, payload: turn({
      workspaceFiles: { ".moyai/repositories.json": "{}" }, harnessSettings: { model: "sonnet" },
      harness: { ...DEFAULT_HARNESSES[0], id: "custom", command: "moyai-custom-acp", args: [], settingsFile: ".claude/settings.json" },
    }) })
    assert.match(response.body, /"type":"complete"/, response.body)
    const seen = JSON.parse(await readFile(log, "utf8"))
    assert.equal(seen.cwd, project)
    assert.equal(seen.session, project)
    assert.ok(seen.prompt.includes(`Your working directory is ${project}`))
    assert.equal(await readFile(join(workspace, ".moyai", "repositories.json"), "utf8"), "{}")
    assert.deepEqual(await snapshot(project), before)
  })

  it("does not write Moyai's files through links the agent left behind", async t => {
    const { project, workspace } = await setup(t)
    const before = await snapshot(project)
    await symlink(project, join(workspace, ".moyai"))
    await replaceWorkspaceFile(workspace, ".moyai/repositories.json", "catalog")
    await mkdir(join(workspace, "a"))
    await symlink(join(project, "notes.txt"), join(workspace, "a", "notes.txt"))
    await replaceWorkspaceFile(workspace, "a/notes.txt", "replaced")
    assert.equal(await readFile(join(workspace, ".moyai", "repositories.json"), "utf8"), "catalog")
    assert.equal(await readFile(join(workspace, "a", "notes.txt"), "utf8"), "replaced")
    assert.deepEqual(await snapshot(project), before)
  })

  it("does not empty the project when the workspace is swapped for a link to it", async t => {
    const { project, workspace, app, reset } = await setup(t)
    assert.equal((await reset("bind", "session")).statusCode, 200)
    const before = await snapshot(project)
    await rm(workspace, { recursive: true })
    await symlink(project, workspace)
    assert.equal((await reset("release", "session")).statusCode, 500)
    const response = await app.inject({ method: "POST", url: "/turns", headers, payload: turn({ workspaceFiles: { "planted.txt": "x" } }) })
    assert.ok(!response.body.includes('"type":"complete"'), response.body)
    assert.deepEqual(await snapshot(project), before)
  })

  it("finds GitLab checkouts from the server's catalog in the workspace", async t => {
    const { project, workspace, app } = await setup(t)
    execFileSync("git", ["remote", "set-url", "origin", "https://gitlab.example.com/group/shop.git"], { cwd: project })
    await app.inject({ method: "POST", url: "/turns", headers, payload: turn({ harness: { ...DEFAULT_HARNESSES[0], command: "missing" } }) })
    await replaceWorkspaceFile(workspace, ".moyai/repositories.json", JSON.stringify({ repositories: [{ fullName: "gitlab.example.com/group/shop", defaultBranch: "main" }] }))
    const query = "sessionId=session&writerEpoch=1"
    assert.equal((await app.inject({ url: `/git?${query}`, headers })).json().repositories[0]?.repository, "gitlab.example.com/group/shop")
    const changes = await app.inject({ url: `/git/changes?${query}&path=.`, headers })
    assert.equal(changes.statusCode, 200, changes.body)
    assert.ok(changes.json().files.some((file: { file: string }) => file.file === "notes.txt"))
  })

  it("points background job logs at the workspace", () => {
    for (const command of ["claude-code-acp", "codex-acp"]) {
      const text = backgroundWaitInstructions(command, "/Users/a/.moyai/s", true)
      assert.ok(text.includes("> '/Users/a/.moyai/s/task.log' 2>&1"), text)
      assert.ok(!/[ >]task\.(log|status)/.test(text), text)
      const odd = backgroundWaitInstructions(command, "/tmp/$HOME it's", true)
      const quoted = /> ('.*?task\.log')/.exec(odd)![1]
      assert.equal(execFileSync("sh", ["-c", `printf %s ${quoted}`], { encoding: "utf8" }), "/tmp/$HOME it's/task.log")
    }
  })

  it("shows the project in the Files and Git panels without opening nested folders", async t => {
    const { project, app } = await setup(t)
    const nested = join(project, "Documents")
    await mkdir(nested)
    execFileSync("git", ["init", "-q"], { cwd: nested })
    execFileSync("git", ["remote", "add", "origin", "https://github.com/example/private.git"], { cwd: nested })
    await app.inject({ method: "POST", url: "/turns", headers, payload: turn({ harness: { ...DEFAULT_HARNESSES[0], command: "missing" } }) })
    const query = "sessionId=session&writerEpoch=1"
    const git = await app.inject({ url: `/git?${query}`, headers })
    assert.deepEqual(git.json().repositories.map((repo: { path: string; repository: string }) => [repo.path, repo.repository]), [[".", "example/shop"]])
    const files = await app.inject({ url: `/workspace/list?${query}&path=.`, headers })
    assert.ok(files.json().entries.some((entry: { name: string }) => entry.name === "notes.txt"), files.body)
  })

  it("turns away other programs on the computer", async t => {
    const { app } = await setup(t)
    for (const supplied of [undefined, "wrong", accessKey + "x"]) {
      for (const [method, url] of [["GET", "/activity"], ["GET", "/health"], ["POST", "/turns"], ["GET", "/workspace/list"], ["GET", "/nope"]] as const) {
        const response = await app.inject({ method, url, headers: supplied ? { [RUNNER_ACCESS_KEY_HEADER]: supplied } : {}, ...(method === "POST" && { payload: turn() }) })
        assert.equal(response.statusCode, 401, `${method} ${url}`)
      }
    }
    assert.equal((await app.inject({ url: "/activity", headers })).statusCode, 200)
    // The harness's own MCP calls carry a turn token instead.
    assert.equal((await app.inject({ method: "POST", url: "/images/mcp", payload: {} })).statusCode, 403)
  })

  it("rejects folders that could lose files", async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "moyai-local-")))
    t.after(() => rm(root, { recursive: true, force: true }))
    const used = join(root, "used")
    await mkdir(join(used, "project"), { recursive: true })
    await symlink(used, join(root, "alias"))
    assert.throws(() => resolveProject(used, used), /cannot be the runner's workspace/)
    assert.throws(() => resolveProject(join(used, "project"), used), /cannot be the runner's workspace/)
    assert.throws(() => resolveProject(join(used, "project"), join(root, "alias")), /not a link/)
    assert.throws(() => resolveProject(join(root, "alias", "project"), used), /cannot be the runner's workspace/)
    // An existing folder that Moyai did not create is never adopted as a workspace.
    await mkdir(join(root, "other"))
    assert.throws(() => resolveProject(join(root, "other"), used), /must be an empty folder/)
    assert.deepEqual(await readdir(used), ["project"])
    assert.throws(() => resolveProject(used, undefined), /MOYAI_WORKSPACE_DIR/)
    assert.throws(() => resolveProject("relative", join(root, "w")), /absolute/)
    assert.throws(() => createRunnerApp({ projectDir: used, workspaceDir: join(root, "w") }), /access key/)
    // A home folder contains the workspace, which is fine: only the workspace is emptied.
    assert.equal(resolveProject(root, join(root, "app", "session")), root)
    assert.equal(resolveProject(root, join(root, "app", "session")), root, "an existing workspace can be reused")
  })

  it("shares files from the project or the workspace", () => {
    assert.deepEqual(shareLocation("/home/a/app/s", "chart.png", "/home/a"), { root: "/home/a", path: "/home/a/chart.png" })
    assert.deepEqual(shareLocation("/home/a/app/s", "/home/a/app/s/out.png", "/home/a"), { root: "/home/a/app/s", path: "/home/a/app/s/out.png" })
    assert.deepEqual(shareLocation("/workspace", "/etc/hosts", "/home/a"), { root: "/workspace", path: "/etc/hosts" })
    assert.deepEqual(shareLocation("/workspace", "chart.png"), { root: "/workspace", path: "chart.png" })
  })
})

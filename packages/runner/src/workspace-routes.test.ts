// Characterization tests for the runner's workspace read routes (folder listing, file
// preview, Git status and changed files), driven over HTTP the way the server calls them.
// They pin today's behaviour ahead of the core/durable refactor (#2114).
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, type TestContext } from "node:test"
import { createRunnerApp } from "./index.js"
import { workspaceRepositories } from "./session-git.js"

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
const gitIn = (cwd: string) => (...args: string[]) => execFileSync("git", [
  "-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", ...args,
], { cwd, stdio: "pipe", env: gitEnv }).toString().trim()

async function checkout(root: string, path: string, remote: string | null = "https://github.com/example/project.git", branch = "main") {
  const cwd = join(root, path)
  await mkdir(cwd, { recursive: true })
  const git = gitIn(cwd)
  git("init", "-b", branch)
  if (remote) git("remote", "add", "origin", remote)
  return git
}

async function workspaceFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "moyai-workspace-routes-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

/** A runner whose workspace is bound to `session` at writer epoch 1, as it is once the server has used it. */
async function boundRunner(t: TestContext, workspaceDir: string) {
  const app = createRunnerApp({ workspaceDir, computer: false })
  t.after(() => app.close())
  const bind = await app.inject({ method: "POST", url: "/checkpoint", payload: {
    sessionId: "session", writerEpoch: 1, uploadUrl: "http://127.0.0.1:1/checkpoint",
  } })
  assert.notEqual(bind.statusCode, 200)
  const get = (route: string, params: Record<string, string | string[]> = {}, binding: Record<string, string> = {}) => {
    const query = new URLSearchParams({ sessionId: "session", writerEpoch: "1", ...binding })
    for (const [name, value] of Object.entries(params)) for (const item of [value].flat()) query.append(name, item)
    return app.inject(`${route}?${query}`)
  }
  return { app, get }
}

const stale = { error: "The workspace changed. Try again.", code: "STALE_WRITER" }
const routes: Array<[string, Record<string, string>]> = [
  ["/workspace/list", {}], ["/workspace/file", { file: "notes.txt" }], ["/git", {}], ["/git/changes", { path: "." }],
]

it("serves workspace reads only to the session and writer epoch that hold the workspace", async t => {
  const root = await workspaceFixture(t)
  await writeFile(join(root, "notes.txt"), "notes\n")
  const git = await checkout(root, ".")
  git("add", ".")

  // Before any session has used the workspace, every read is refused.
  const unbound = createRunnerApp({ workspaceDir: root, computer: false })
  t.after(() => unbound.close())
  for (const [route, params] of routes) {
    const response = await unbound.inject(`${route}?${new URLSearchParams({ sessionId: "session", writerEpoch: "1", ...params })}`)
    assert.equal(response.statusCode, 409, route)
    assert.deepEqual(response.json(), stale, route)
  }

  const { app, get } = await boundRunner(t, root)
  for (const [route, params] of routes) {
    assert.equal((await get(route, params)).statusCode, 200, route)
    for (const binding of [{ sessionId: "another-session" }, { writerEpoch: "2" }] as Array<Record<string, string>>) {
      const response = await get(route, params, binding)
      assert.equal(response.statusCode, 409, route)
      assert.deepEqual(response.json(), stale, route)
    }
    // A binding that is missing or malformed is a bad request, not a stale writer.
    for (const query of ["", "sessionId=session", "writerEpoch=1", "sessionId=&writerEpoch=1", "sessionId=session&writerEpoch=0",
      "sessionId=session&writerEpoch=1.5", "sessionId=session&writerEpoch=one"]) {
      const response = await app.inject(`${route}?${query}&${new URLSearchParams(params)}`)
      assert.equal(response.statusCode, 400, `${route}?${query}`)
      assert.deepEqual(response.json(), { error: "Invalid workspace binding." }, `${route}?${query}`)
    }
  }
})

it("lists the workspace root by default and a named folder on request", async t => {
  const root = await workspaceFixture(t)
  await mkdir(join(root, "src", "deep"), { recursive: true })
  await writeFile(join(root, "src", "app.ts"), "export {}\n")
  await writeFile(join(root, "readme.md"), "# Title\n")
  await writeFile(join(root, ".env"), "KEY=value\n")
  await symlink("readme.md", join(root, "link"))
  const { get } = await boundRunner(t, root)

  const top = await get("/workspace/list")
  assert.equal(top.statusCode, 200, top.body)
  // Folders first, then names in order; hidden files are listed, and only files carry a size.
  assert.deepEqual(top.json(), { truncated: false, entries: [
    { name: "src", kind: "dir" },
    { name: ".env", kind: "file", size: 10 },
    { name: "link", kind: "symlink" },
    { name: "readme.md", kind: "file", size: 8 },
  ] })
  assert.deepEqual((await get("/workspace/list", { dir: "." })).json(), top.json())
  assert.deepEqual((await get("/workspace/list", { dir: "src" })).json(), { truncated: false, entries: [
    { name: "deep", kind: "dir" }, { name: "app.ts", kind: "file", size: 10 },
  ] })
  assert.deepEqual((await get("/workspace/list", { dir: "src/deep" })).json(), { truncated: false, entries: [] })
})

it("answers a folder listing it cannot serve with 400 for a bad path and 404 for a missing folder", async t => {
  const root = await workspaceFixture(t)
  const outside = await workspaceFixture(t)
  await mkdir(join(root, "src"))
  await writeFile(join(root, "README.md"), "# Title\n")
  await symlink(outside, join(root, "outside"))
  const { get } = await boundRunner(t, root)

  for (const dir of ["..", "/etc", "src/..", "src//deep", "src/", "", "src\\deep", "a/".repeat(600) + "a", ["src", "src"]]) {
    const response = await get("/workspace/list", { dir })
    assert.equal(response.statusCode, 400, String(dir))
    assert.deepEqual(response.json(), { error: "Invalid folder path." }, String(dir))
  }
  // A file, a folder that is not there and a symlink out of the workspace all look missing.
  for (const dir of ["missing", "README.md", "outside", "src/missing"]) {
    const response = await get("/workspace/list", { dir })
    assert.equal(response.statusCode, 404, dir)
    assert.deepEqual(response.json(), { error: "This folder does not exist in the workspace." }, dir)
  }
})

it("previews a file as base64 up to 256 KiB and returns it whole, up to 8 MiB, only for full=1", async t => {
  const root = await workspaceFixture(t)
  await mkdir(join(root, "src"))
  await writeFile(join(root, "src", "app.ts"), "const value = 1\n")
  await writeFile(join(root, "empty.txt"), "")
  await writeFile(join(root, "logo.bin"), Buffer.from([0x89, 0x50, 0x00, 0x47]))
  const big = Buffer.alloc(300 * 1024, "x")
  await writeFile(join(root, "big.txt"), big)
  await writeFile(join(root, "huge.bin"), Buffer.alloc(8 * 1024 * 1024 + 1, 1))
  const { get } = await boundRunner(t, root)

  assert.deepEqual((await get("/workspace/file", { file: "src/app.ts" })).json(), {
    content: Buffer.from("const value = 1\n").toString("base64"), size: 16, truncated: false, binary: false,
  })
  assert.deepEqual((await get("/workspace/file", { file: "empty.txt" })).json(), { content: "", size: 0, truncated: false, binary: false })
  assert.deepEqual((await get("/workspace/file", { file: "logo.bin" })).json(), {
    content: Buffer.from([0x89, 0x50, 0x00, 0x47]).toString("base64"), size: 4, truncated: false, binary: true,
  })

  // Any value other than full=1 keeps the preview limit.
  for (const params of [{}, { full: "0" }, { full: "true" }, { full: "" }] as Array<Record<string, string>>) {
    const preview = (await get("/workspace/file", { file: "big.txt", ...params })).json()
    assert.deepEqual({ size: preview.size, truncated: preview.truncated, binary: preview.binary },
      { size: big.length, truncated: true, binary: false }, JSON.stringify(params))
    assert.deepEqual(Buffer.from(preview.content, "base64"), big.subarray(0, 256 * 1024), JSON.stringify(params))
  }
  const whole = (await get("/workspace/file", { file: "big.txt", full: "1" })).json()
  assert.equal(whole.truncated, false)
  assert.deepEqual(Buffer.from(whole.content, "base64"), big)
  const capped = (await get("/workspace/file", { file: "huge.bin", full: "1" })).json()
  assert.deepEqual({ size: capped.size, truncated: capped.truncated }, { size: 8 * 1024 * 1024 + 1, truncated: true })
  assert.equal(Buffer.from(capped.content, "base64").byteLength, 8 * 1024 * 1024)
})

it("answers a file it cannot serve with 400 for a bad path and 404 for anything that is not a regular file inside", async t => {
  const root = await workspaceFixture(t)
  const outside = await workspaceFixture(t)
  await mkdir(join(root, "src"))
  await writeFile(join(root, "README.md"), "# Title\n")
  await writeFile(join(outside, "secret.txt"), "secret")
  await symlink(join(outside, "secret.txt"), join(root, "leak.txt"))
  await symlink("README.md", join(root, "alias.md"))
  await symlink(outside, join(root, "outside"))
  const { app, get } = await boundRunner(t, root)

  const missing = await app.inject("/workspace/file?sessionId=session&writerEpoch=1")
  assert.equal(missing.statusCode, 400)
  assert.deepEqual(missing.json(), { error: "Invalid file path." })
  for (const file of ["../secret.txt", "/etc/passwd", "src/../README.md", "src//app.ts", "", ".", "README.md/", "a/".repeat(600) + "a",
    ["README.md", "README.md"]]) {
    const response = await get("/workspace/file", { file })
    assert.equal(response.statusCode, 400, String(file))
    assert.deepEqual(response.json(), { error: "Invalid file path." }, String(file))
  }
  // Symlinks are never followed, even to a file inside the workspace.
  for (const file of ["missing.txt", "src", "leak.txt", "alias.md", "outside/secret.txt", "missing/README.md"]) {
    const response = await get("/workspace/file", { file })
    assert.equal(response.statusCode, 404, file)
    assert.deepEqual(response.json(), { error: "This file does not exist in the workspace." }, file)
    assert.ok(!response.body.includes("secret"), file)
  }
})

it("reports a checkout's changed files over HTTP and a conflict when the path is not a checkout", async t => {
  const root = await workspaceFixture(t)
  const path = "repositories/example/project"
  const git = await checkout(root, path)
  const cwd = join(root, path)
  await writeFile(join(cwd, "edited.txt"), "before\n")
  await writeFile(join(cwd, "removed.txt"), "gone\n")
  await writeFile(join(cwd, "old name.txt"), "renamed content that stays the same\n")
  git("add", ".")
  git("commit", "-m", "First commit")
  await writeFile(join(cwd, "edited.txt"), "after\n")
  await rm(join(cwd, "removed.txt"))
  git("mv", "old name.txt", "new name.txt")
  await mkdir(join(cwd, "docs"))
  await writeFile(join(cwd, "docs", "new.md"), "new\n")
  await mkdir(join(root, "plain"))
  const { app, get } = await boundRunner(t, root)

  const changes = await get("/git/changes", { path })
  assert.equal(changes.statusCode, 200, changes.body)
  const body = changes.json() as { files: Array<{ file: string }>; truncated: boolean }
  assert.equal(body.truncated, false)
  assert.deepEqual(body.files.sort((a, b) => a.file.localeCompare(b.file)), [
    // Untracked files are listed one by one, not as their folder.
    { file: "docs/new.md", status: "untracked" },
    { file: "edited.txt", status: "modified" },
    { file: "new name.txt", status: "renamed", from: "old name.txt" },
    { file: "removed.txt", status: "deleted" },
  ])

  const conflict = { error: "The checkout changed. Refresh the Git status and try again." }
  for (const notCheckout of ["plain", "missing", ".", "../outside", "/etc", `${path}/docs`]) {
    const response = await get("/git/changes", { path: notCheckout })
    assert.equal(response.statusCode, 409, notCheckout)
    assert.deepEqual(response.json(), conflict, notCheckout)
  }
  for (const query of ["", "&path=a&path=b"]) {
    const response = await app.inject("/git/changes?sessionId=session&writerEpoch=1" + query)
    assert.equal(response.statusCode, 400, query)
    assert.deepEqual(response.json(), { error: "Invalid checkout path." }, query)
  }
})

it("reports Git status for the whole workspace or one checkout over HTTP", async t => {
  const root = await workspaceFixture(t)
  const path = "repositories/example/project"
  const git = await checkout(root, path)
  git("commit", "--allow-empty", "-m", "First commit", "-m", "Why it exists.")
  await mkdir(join(root, "plain"))
  const { app, get } = await boundRunner(t, root)
  const repository = {
    path, repository: "example/project", branch: "main", upstream: null, ahead: null, dirty: false,
    lastCommit: { id: git("rev-parse", "HEAD"), subject: "First commit", body: "Why it exists." },
  }

  const scan = await get("/git")
  assert.equal(scan.statusCode, 200, scan.body)
  assert.deepEqual(scan.json(), { repositories: [repository], truncated: false })
  assert.deepEqual((await get("/git", { path })).json(), { repositories: [repository], truncated: false })
  // A folder that is not a checkout, or a path outside the workspace, is an empty answer rather than an error.
  for (const other of ["plain", "missing", "../outside", "."]) {
    const response = await get("/git", { path: other })
    assert.equal(response.statusCode, 200, other)
    assert.deepEqual(response.json(), { repositories: [], truncated: false }, other)
  }
  const repeated = await app.inject("/git?sessionId=session&writerEpoch=1&path=a&path=b")
  assert.equal(repeated.statusCode, 400)
  assert.deepEqual(repeated.json(), { error: "Invalid checkout path." })
})

it("finds checkouts at the root, under repositories/<owner>/ and in top-level folders, in that order", async t => {
  const root = await workspaceFixture(t)
  const commit = async (path: string, remote: string | null) => {
    const git = await checkout(root, path, remote)
    git("commit", "--allow-empty", "-m", "First commit")
  }
  await commit(".", "https://github.com/example/root.git")
  await commit("zeta", "git@github.com:example/zeta.git")
  await commit("alpha", "ssh://git@github.com/example/alpha")
  await commit("repositories/beta/two", "https://github.com/beta/two.git")
  await commit("repositories/beta/one", "https://github.com/beta/one")
  await commit("repositories/acme/api", "https://github.com/acme/api.git/")
  // None of these count: hidden folders, deeper nesting, no origin, and a host the server did not list.
  await commit(".hidden", "https://github.com/example/hidden.git")
  await commit("repositories/.cache/tool", "https://github.com/example/cached.git")
  await commit("repositories/acme/.tmp", "https://github.com/example/tmp.git")
  await commit("alpha/nested", "https://github.com/example/nested.git")
  await commit("repositories/acme/api/vendor/lib", "https://github.com/example/vendored.git")
  await commit("local-only", null)
  await commit("elsewhere", "https://gitlab.example.com/group/project.git")
  await mkdir(join(root, "plain"))
  await writeFile(join(root, "plain", ".git"), "not a git file")

  const status = await workspaceRepositories(root)
  assert.equal(status.truncated, false)
  assert.deepEqual(status.repositories.map(repo => [repo.path, repo.repository]), [
    [".", "example/root"],
    ["repositories/acme/api", "acme/api"],
    ["repositories/beta/one", "beta/one"],
    ["repositories/beta/two", "beta/two"],
    ["alpha", "example/alpha"],
    ["zeta", "example/zeta"],
  ])
  // A scoped read still finds a checkout the scan does not look for.
  assert.deepEqual((await workspaceRepositories(root, "alpha/nested")).repositories.map(repo => repo.repository), ["example/nested"])
  assert.deepEqual(await workspaceRepositories(root, "local-only"), { repositories: [], truncated: false })
  assert.deepEqual(await workspaceRepositories(root, "elsewhere"), { repositories: [], truncated: false })
})

it("describes branch state for detached, unborn, tracking and untracked branches", async t => {
  const root = await workspaceFixture(t)
  const git = await checkout(root, "project")
  const cwd = join(root, "project")
  const read = async () => (await workspaceRepositories(root, "project")).repositories[0]

  // No commits yet: the branch has a name and nothing else.
  assert.deepEqual(await read(), {
    path: "project", repository: "example/project", branch: "main", upstream: null, ahead: null, dirty: false, lastCommit: null,
  })
  await writeFile(join(cwd, "README.md"), "Hello\n")
  assert.equal((await read())?.dirty, true)
  git("add", ".")
  git("commit", "-m", "s".repeat(300), "-m", "  Body line one.\n\nBody line two.  ")
  const first = git("rev-parse", "HEAD")
  assert.deepEqual(await read(), {
    path: "project", repository: "example/project", branch: "main", upstream: null, ahead: null, dirty: false,
    lastCommit: { id: first, subject: "s".repeat(256), body: "Body line one.\n\nBody line two." },
  })

  // Without a tracking branch, the remote's default branch stands in as the upstream.
  git("update-ref", "refs/remotes/origin/main", "HEAD")
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
  git("switch", "-c", "feature/untracked")
  git("commit", "--allow-empty", "-m", "One")
  git("commit", "--allow-empty", "-m", "Two")
  const untracked = await read()
  assert.deepEqual({ branch: untracked?.branch, upstream: untracked?.upstream, ahead: untracked?.ahead, dirty: untracked?.dirty },
    { branch: "feature/untracked", upstream: "origin/main", ahead: 2, dirty: false })

  // A tracking branch reports its own upstream and how far ahead of it the branch is.
  git("update-ref", "refs/remotes/origin/release", first)
  git("branch", "--set-upstream-to", "origin/release")
  git("commit", "--allow-empty", "-m", "Three")
  const tracking = await read()
  assert.deepEqual({ branch: tracking?.branch, upstream: tracking?.upstream, ahead: tracking?.ahead },
    { branch: "feature/untracked", upstream: "origin/release", ahead: 3 })
  assert.equal(tracking?.lastCommit?.subject, "Three")

  // A detached HEAD has no branch, and no upstream is guessed for it.
  git("checkout", "--detach")
  const detached = await read()
  assert.deepEqual({ branch: detached?.branch, upstream: detached?.upstream, ahead: detached?.ahead, id: detached?.lastCommit?.id },
    { branch: null, upstream: null, ahead: null, id: git("rev-parse", "HEAD") })

  // Ignored files do not make a checkout dirty; untracked ones do.
  await writeFile(join(cwd, ".gitignore"), "build/\n")
  git("add", ".gitignore")
  git("commit", "-m", "Ignore build output")
  await mkdir(join(cwd, "build"))
  await writeFile(join(cwd, "build", "out.js"), "")
  assert.equal((await read())?.dirty, false)
  await writeFile(join(cwd, "scratch.txt"), "")
  assert.equal((await read())?.dirty, true)
})

it("reports a workspace it cannot scan as truncated instead of failing", async t => {
  const root = await workspaceFixture(t)
  assert.deepEqual(await workspaceRepositories(join(root, "missing")), { repositories: [], truncated: true })
  assert.deepEqual(await workspaceRepositories(join(root, "missing"), "."), { repositories: [], truncated: false })
  assert.deepEqual(await workspaceRepositories(root), { repositories: [], truncated: false })
})

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { createRunnerApp } from "./index.js"
import { checkoutChanges, parseChangedFiles, workspaceFilePatch } from "./session-git.js"
import { listWorkspaceDirectory, readWorkspaceFile, WorkspaceReadError } from "./workspace-files.js"

async function workspaceFixture(t: { after(fn: () => Promise<unknown>): void }) {
  const root = await mkdtemp(join(tmpdir(), "moyai-workspace-files-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

it("lists workspace folders with directories first and file sizes", async t => {
  const root = await workspaceFixture(t)
  await mkdir(join(root, "src"))
  await writeFile(join(root, "zebra.txt"), "stripes")
  await writeFile(join(root, "src", "app.ts"), "export {}\n")
  await symlink("zebra.txt", join(root, "alias"))

  const listing = await listWorkspaceDirectory(root, ".")
  assert.equal(listing.truncated, false)
  assert.deepEqual(listing.entries, [
    { name: "src", kind: "dir" },
    { name: "alias", kind: "symlink" },
    { name: "zebra.txt", kind: "file", size: 7 },
  ])
  const nested = await listWorkspaceDirectory(root, "src")
  assert.deepEqual(nested.entries, [{ name: "app.ts", kind: "file", size: 10 }])
})

it("rejects traversal, absolute paths and folders outside the workspace", async t => {
  const root = await workspaceFixture(t)
  await mkdir(join(root, "src"))
  for (const dir of ["..", "../", "/etc", "src/../..", "a//b"]) {
    await assert.rejects(listWorkspaceDirectory(root, dir), (error: WorkspaceReadError) => error.statusCode === 400)
  }
  await assert.rejects(listWorkspaceDirectory(root, "missing"), (error: WorkspaceReadError) => error.statusCode === 404)
})

it("reads a text file, flags binary content and truncates long files", async t => {
  const root = await workspaceFixture(t)
  await mkdir(join(root, "src"))
  await writeFile(join(root, "src", "app.ts"), "const value = 1\n")
  const text = await readWorkspaceFile(root, "src/app.ts")
  assert.deepEqual(text, {
    content: Buffer.from("const value = 1\n").toString("base64"),
    size: 16, truncated: false, binary: false,
  })

  await writeFile(join(root, "logo.bin"), Buffer.from([0x89, 0x50, 0x00, 0x47]))
  const binary = await readWorkspaceFile(root, "logo.bin")
  assert.equal(binary.binary, true)

  await writeFile(join(root, "big.txt"), "x".repeat(300 * 1024))
  const long = await readWorkspaceFile(root, "big.txt")
  assert.equal(long.truncated, true)
  assert.equal(long.size, 300 * 1024)
  assert.equal(Buffer.from(long.content, "base64").byteLength, 256 * 1024)
  const whole = await readWorkspaceFile(root, "big.txt", 1024 * 1024)
  assert.equal(whole.truncated, false)
  assert.equal(Buffer.from(whole.content, "base64").byteLength, 300 * 1024)
})

it("rejects a reader-less named pipe without blocking", async t => {
  const root = await workspaceFixture(t)
  execFileSync("mkfifo", [join(root, "pipe")])
  const read = readWorkspaceFile(root, "pipe")
  const timeout = new Promise<"timeout">(resolve => setTimeout(() => resolve("timeout"), 2000))
  const outcome = await Promise.race([read.then(() => "read", () => "rejected"), timeout])
  assert.equal(outcome, "rejected")
  await assert.rejects(read, (error: WorkspaceReadError) => error.statusCode === 404)
})

it("diffs a staged rename against the original path instead of a full addition", async t => {
  const root = await workspaceFixture(t)
  const cwd = join(root, "repo")
  await mkdir(cwd)
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", ...args,
  ], { cwd, stdio: "pipe" }).toString().trim()
  git("init", "-b", "main")
  git("remote", "add", "origin", "https://github.com/example/project.git")
  const kept = Array.from({ length: 8 }, (_, i) => `const kept${i} = ${i}`).join("\n")
  await writeFile(join(cwd, "old.ts"), `${kept}\nconst before = 2\n`)
  git("add", ".")
  git("commit", "-m", "First commit")
  git("mv", "old.ts", "new.ts")
  await writeFile(join(cwd, "new.ts"), `${kept}\nconst after = 2\n`)
  git("add", "new.ts")

  const patch = (await workspaceFilePatch(root, "repo", "new.ts", "old.ts")).toString()
  assert.match(patch, /rename from old\.ts/)
  assert.match(patch, /rename to new\.ts/)
  assert.match(patch, /^-const before = 2$/m)
  assert.match(patch, /^\+const after = 2$/m)
  assert.doesNotMatch(patch, /^\+const kept0 = 0$/m)
})

it("refuses to follow symlinks or read directories as files", async t => {
  const root = await workspaceFixture(t)
  const outside = await mkdtemp(join(tmpdir(), "moyai-outside-"))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await writeFile(join(outside, "secret.txt"), "secret")
  await symlink(join(outside, "secret.txt"), join(root, "leak.txt"))
  await symlink(outside, join(root, "leakdir"))
  await mkdir(join(root, "src"))

  await assert.rejects(readWorkspaceFile(root, "leak.txt"), (error: WorkspaceReadError) => error.statusCode === 404)
  await assert.rejects(readWorkspaceFile(root, "leakdir/secret.txt"), (error: WorkspaceReadError) => error.statusCode === 404)
  await assert.rejects(readWorkspaceFile(root, "src"), (error: WorkspaceReadError) => error.statusCode === 404)
  await assert.rejects(listWorkspaceDirectory(root, "leakdir"), (error: WorkspaceReadError) => error.statusCode === 404)
})

it("sorts a large folder before truncating its listing", async t => {
  const root = await workspaceFixture(t)
  for (let i = 0; i < 510; i++) await writeFile(join(root, `file-${String(i).padStart(3, "0")}.txt`), "x")
  await mkdir(join(root, "zzz-last-dir"))
  const listing = await listWorkspaceDirectory(root, ".")
  assert.equal(listing.truncated, true)
  assert.equal(listing.entries.length, 500)
  // The directory sorts last by name but first by kind; truncation must not drop it.
  assert.deepEqual(listing.entries[0], { name: "zzz-last-dir", kind: "dir" })
  assert.equal(listing.entries[1]?.name, "file-000.txt")
})

it("parses porcelain v2 change entries, including renames and spaces in paths", () => {
  const h = "0".repeat(40)
  const output = [
    "# branch.head main",
    `1 .M N... 100644 100644 100644 ${h} ${h} src/app file.ts`,
    `1 A. N... 000000 100644 100644 ${h} ${h} added.ts`,
    `1 .D N... 100644 100644 000000 ${h} ${h} gone.ts`,
    `2 R. N... 100644 100644 100644 ${h} ${h} R100 new name.ts`,
    "old name.ts",
    `u UU N... 100644 100644 100644 100644 ${h} ${h} ${h} conflicted.ts`,
    "? notes.txt",
    "",
  ].join("\0")
  assert.deepEqual(parseChangedFiles(output), {
    files: [
      { file: "src/app file.ts", status: "modified" },
      { file: "added.ts", status: "added" },
      { file: "gone.ts", status: "deleted" },
      { file: "new name.ts", status: "renamed", from: "old name.ts" },
      { file: "conflicted.ts", status: "modified" },
      { file: "notes.txt", status: "untracked" },
    ],
    truncated: false,
  })
})

it("reports copies as additions and drops oversize paths as truncation", () => {
  const h = "0".repeat(40)
  const long = "d/".repeat(600) + "deep.ts"
  const output = [
    `2 C. N... 100644 100644 100644 ${h} ${h} C95 copied.ts`,
    "source.ts",
    `? ${long}`,
    "? kept.ts",
    "",
  ].join("\0")
  // A copy leaves the original in place; labeling it a rename would hide that. Oversize paths
  // must degrade to truncation instead of failing the whole response against the shared schema.
  assert.deepEqual(parseChangedFiles(output), {
    files: [
      { file: "copied.ts", status: "added" },
      { file: "kept.ts", status: "untracked" },
    ],
    truncated: true,
  })
})

it("lists a real checkout's staged, unstaged and untracked changes", async t => {
  const root = await workspaceFixture(t)
  const cwd = join(root, "repo")
  await mkdir(cwd)
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim()
  git("init", "-b", "main")
  git("remote", "add", "origin", "https://github.com/example/project.git")
  await writeFile(join(cwd, "kept.txt"), "kept\n")
  await writeFile(join(cwd, "edited.txt"), "before\n")
  git("add", ".")
  git("-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "-m", "First commit")
  await writeFile(join(cwd, "edited.txt"), "after\n")
  await writeFile(join(cwd, "fresh.txt"), "fresh\n")
  git("add", "fresh.txt")
  await writeFile(join(cwd, "untracked.txt"), "untracked\n")

  const changes = await checkoutChanges(root, "repo")
  assert.ok(changes)
  assert.equal(changes.truncated, false)
  assert.deepEqual(changes.files.sort((a, b) => a.file.localeCompare(b.file)), [
    { file: "edited.txt", status: "modified" },
    { file: "fresh.txt", status: "added" },
    { file: "untracked.txt", status: "untracked" },
  ])

  // A plain folder is not a checkout: the caller reports it as changed/missing, not an empty diff.
  await mkdir(join(root, "plain"))
  assert.equal(await checkoutChanges(root, "plain"), undefined)
})

it("streams workspace PDFs and videos with ranges, typed from their bytes", async t => {
  const root = await workspaceFixture(t)
  const outside = await workspaceFixture(t)
  const pdf = Buffer.from("%PDF-1.7\nbody")
  const video = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(300 * 1024, 7)])
  await writeFile(join(root, "report.pdf"), pdf)
  await writeFile(join(root, "demo.mp4"), video)
  await writeFile(join(root, "page.pdf"), "<script>alert(1)</script>")
  await writeFile(join(outside, "secret.pdf"), pdf)
  await symlink(join(outside, "secret.pdf"), join(root, "leak.pdf"))
  const app = createRunnerApp({ workspaceDir: root })
  t.after(() => app.close())
  // A checkpoint attempt binds the workspace to this session and writer.
  await app.inject({ method: "POST", url: "/checkpoint", payload: { sessionId: "session", writerEpoch: 1, uploadUrl: "http://127.0.0.1:1/checkpoint" } })
  const get = (file: string, headers = {}, epoch = 1) =>
    app.inject({ url: `/workspace/media?${new URLSearchParams({ sessionId: "session", writerEpoch: String(epoch), file })}`, headers })

  const whole = await get("report.pdf")
  assert.equal(whole.statusCode, 200, whole.body)
  assert.equal(whole.headers["content-type"], "application/pdf")
  assert.deepEqual(whole.rawPayload, pdf)
  const part = await get("demo.mp4", { range: "bytes=4-11" })
  assert.equal(part.statusCode, 206)
  assert.equal(part.headers["content-type"], "video/mp4")
  assert.equal(part.headers["content-range"], `bytes 4-11/${video.length}`)
  assert.equal(part.body, "ftypisom")
  assert.equal((await get("demo.mp4", { range: `bytes=${video.length}-` })).statusCode, 416)
  assert.equal((await get("page.pdf")).statusCode, 415)
  for (const file of ["leak.pdf", "missing.pdf"]) assert.equal((await get(file)).statusCode, 404)
  assert.equal((await get("../secret.pdf")).statusCode, 400)
  assert.equal((await get("report.pdf", {}, 2)).statusCode, 409)
})

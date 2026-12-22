import assert from "node:assert/strict"
import { buffer } from "node:stream/consumers"
import { it } from "node:test"
import type { SessionWorkspaceFile, Upload } from "@moyai/shared"
import { PARENT_FILE_LIMITS, ParentFileError, parentFileError, parentFilePaths, shareParentFiles, withParentFilesNote } from "./parent-files.js"

const png = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), Buffer.alloc(32)])

function workspace(files: Record<string, Buffer | SessionWorkspaceFile>) {
  const reads: string[] = []
  const read = async (path: string): Promise<SessionWorkspaceFile> => {
    reads.push(path)
    const file = files[path]
    if (!file) throw new Error("This file does not exist in the workspace.")
    if (!Buffer.isBuffer(file)) return file
    return { content: file.toString("base64"), size: file.length, truncated: false, binary: file.includes(0) }
  }
  const drafts: Array<{ file: Upload; bytes: Buffer }> = []
  const draft = async (file: Upload, bytes: { read(): Promise<NodeJS.ReadableStream> }) => {
    drafts.push({ file, bytes: await buffer(await bytes.read()) })
  }
  return { read, draft, reads, drafts }
}

it("rejects paths outside the workspace, hidden or credential files and unsupported types", () => {
  for (const path of ["/etc/passwd", "../up.txt", "a/../../b.txt", "a//b.txt", "a\\b.txt", ".env", "dir/.git/config.txt",
    "node_modules/x/index.js", "my-credentials.json", "secret.txt", "server.key", "bin/tool", "x\u0000.txt"]) {
    assert.ok(parentFileError(path), path)
  }
  for (const path of ["mock.html", "docs/screens/home.png", "spec.md"]) assert.equal(parentFileError(path), undefined, path)
  assert.deepEqual(parentFilePaths(["./mock.html", "mock.html", " docs/a.md "]), ["mock.html", "docs/a.md"])
  assert.throws(() => parentFilePaths(Array.from({ length: PARENT_FILE_LIMITS.files + 1 }, (_, i) => `f${i}.txt`)), ParentFileError)
})

it("copies files from the parent workspace as attachment drafts in order", async () => {
  const html = Buffer.from("<html><body>Mock</body></html>")
  const fake = workspace({ "mock.html": html, "shots/home.png": png })
  const uploads = await shareParentFiles(["mock.html", "shots/home.png"], fake.read, fake.draft)
  assert.equal(uploads.length, 2)
  assert.deepEqual(fake.drafts.map(item => [item.file.id, item.file.name, item.file.size]),
    [[uploads[0], "mock.html", html.length], [uploads[1], "home.png", png.length]])
  assert.ok(fake.drafts[0]!.bytes.equals(html))
  assert.ok(fake.drafts[1]!.bytes.equals(png))
  assert.equal(withParentFilesNote("Build it", ["mock.html"]),
    "Build it\n\nFiles shared from the parent session's workspace (attached below, in this order): mock.html")
})

it("stores nothing unless every file is readable, whole, within limits and matches its type", async () => {
  const cases: Array<[Record<string, Buffer | SessionWorkspaceFile>, string[], RegExp]> = [
    [{ "a.txt": Buffer.from("ok") }, ["a.txt", "missing.txt"], /Could not read missing\.txt/],
    [{ "big.txt": { content: "", size: PARENT_FILE_LIMITS.fileBytes + 1, truncated: true, binary: false } }, ["big.txt"], /larger than/],
    [{ "fake.png": Buffer.from("not a png at all, really") }, ["fake.png"], /do not match/],
    [{ "empty.txt": Buffer.alloc(0) }, ["empty.txt"], /non-empty/],
  ]
  for (const [files, paths, message] of cases) {
    const fake = workspace(files)
    await assert.rejects(shareParentFiles(paths, fake.read, fake.draft), (error: Error) => error instanceof ParentFileError && message.test(error.message))
    assert.equal(fake.drafts.length, 0)
  }
  const chunk = Buffer.alloc(PARENT_FILE_LIMITS.fileBytes, "a")
  const fake = workspace({ "1.txt": chunk, "2.txt": chunk, "3.txt": chunk })
  await assert.rejects(shareParentFiles(["1.txt", "2.txt", "3.txt"], fake.read, fake.draft), /in total/)
  assert.equal(fake.drafts.length, 0)
})

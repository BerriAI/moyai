import assert from "node:assert/strict"
import { it } from "node:test"
import { decodeBase64Text, formatByteSize, parseUnifiedDiff } from "../src/components/diff"

it("parses a unified diff into numbered hunks with change counts", () => {
  const patch = [
    "diff --git a/src/app.ts b/src/app.ts",
    "index 83db48f..bf269f4 100644",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,4 +1,5 @@",
    " const one = 1",
    "-const two = 3",
    "+const two = 2",
    "+const three = 3",
    " ",
    " export {}",
    "@@ -10,2 +11,2 @@ function tail() {",
    "-  return old",
    "+  return new_",
    "",
  ].join("\n")
  const diff = parseUnifiedDiff(patch)
  assert.equal(diff.binary, false)
  assert.equal(diff.additions, 3)
  assert.equal(diff.deletions, 2)
  assert.equal(diff.hunks.length, 2)
  assert.equal(diff.hunks[0].header, "@@ -1,4 +1,5 @@")
  assert.deepEqual(diff.hunks[0].lines, [
    { kind: "context", text: "const one = 1", oldLine: 1, newLine: 1 },
    { kind: "del", text: "const two = 3", oldLine: 2 },
    { kind: "add", text: "const two = 2", newLine: 2 },
    { kind: "add", text: "const three = 3", newLine: 3 },
    { kind: "context", text: "", oldLine: 3, newLine: 4 },
    { kind: "context", text: "export {}", oldLine: 4, newLine: 5 },
  ])
  assert.deepEqual(diff.hunks[1].lines, [
    { kind: "del", text: "  return old", oldLine: 10 },
    { kind: "add", text: "  return new_", newLine: 11 },
  ])
})

it("flags binary patches and ignores the no-newline marker", () => {
  const binary = parseUnifiedDiff([
    "diff --git a/logo.png b/logo.png",
    "index 83db48f..bf269f4 100644",
    "GIT binary patch",
    "literal 128",
    "",
  ].join("\n"))
  assert.equal(binary.binary, true)
  assert.equal(binary.hunks.length, 0)

  const diff = parseUnifiedDiff([
    "--- a/notes.txt",
    "+++ b/notes.txt",
    "@@ -1 +1 @@",
    "-old",
    "\\ No newline at end of file",
    "+new",
    "\\ No newline at end of file",
    "",
  ].join("\n"))
  assert.deepEqual(diff.hunks[0].lines, [
    { kind: "del", text: "old", oldLine: 1 },
    { kind: "add", text: "new", newLine: 1 },
  ])
})

it("stops a file's hunks at the next file header in a combined patch", () => {
  const diff = parseUnifiedDiff([
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1 +1 @@",
    "-one",
    "+uno",
    "diff --git a/logo.png b/logo.png",
    "Binary files a/logo.png and b/logo.png differ",
    "",
  ].join("\n"))
  assert.equal(diff.hunks.length, 1)
  assert.equal(diff.binary, true)
  assert.deepEqual(diff.hunks[0].lines.map(line => line.kind), ["del", "add"])
})

it("formats byte sizes and decodes UTF-8 base64 text", () => {
  assert.equal(formatByteSize(512), "512 B")
  assert.equal(formatByteSize(2048), "2.0 KB")
  assert.equal(formatByteSize(3 * 1024 * 1024), "3.0 MB")
  assert.equal(decodeBase64Text(Buffer.from("héllo ✓").toString("base64")), "héllo ✓")
})

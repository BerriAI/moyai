import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { it } from "node:test"
import { decodeBase64Text, diffBlocks, diffColumns, layOutBlocksWhenIdle, formatByteSize, parseUnifiedDiff } from "../src/components/diff"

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

it("splits a long hunk into blocks that keep every line in order", () => {
  const patch = ["@@ -0,0 +1,220 @@", ...Array.from({ length: 220 }, (_, index) => `+line ${index + 1}`), ""].join("\n")
  const [hunk] = parseUnifiedDiff(patch).hunks
  const blocks = diffBlocks(hunk.lines)
  assert.deepEqual(blocks.map(block => block.length), [100, 100, 20])
  assert.deepEqual(blocks.flat(), hunk.lines)
  assert.deepEqual(diffBlocks(hunk.lines, 300).map(block => block.length), [220])
  assert.deepEqual(diffBlocks([]), [])
})

it("measures the widest line of a diff in columns, with tabs and wide characters", () => {
  const diff = parseUnifiedDiff(["@@ -1,3 +1,4 @@", " short", "-\tindented", "+ab\tcd\tlonger line", "+宽字符", ""].join("\n"))
  // "ab" runs to column 8, "cd" to 16, then eleven more characters.
  assert.equal(diffColumns(diff), 27)
  assert.equal(diffColumns(parseUnifiedDiff(["@@ -1 +1 @@", "+宽字符宽字符", ""].join("\n"))), 12)
  assert.equal(diffColumns(parseUnifiedDiff("")), 0)
})

it("lays out and paints only the diff blocks near the screen, at a size known before they are drawn", () => {
  const css = readFileSync(new URL("../src/components/workspace.css", import.meta.url), "utf8")
  const block = /\.diff-block \{([^}]*)\}/.exec(css)?.[1]
  assert.ok(block, "workspace.css styles the diff block")
  assert.match(block, /content-visibility: auto/)
  assert.match(block, /contain-intrinsic-block-size: calc\(var\(--diff-lines\) \* 20px\)/, "a block reserves 20px for each of its lines")
  assert.match(block, /min-width: fit-content/, "a block is never narrower than its own lines, which would clip them")
  assert.match(css, /\.diff-width \{ width: calc\(var\(--diff-columns\) \* 1ch \+ 96px\); \}/, "the diff is as wide as its widest line before that line is drawn")
  assert.match(css, /\.workspace-diff, \.workspace-code \{[^}]*line-height: 20px/, "the reserved height matches the line height")
})

it("lays out the blocks off screen one at a time in quiet moments, and stops when the file is closed", () => {
  const measured: number[] = []
  const file = (count: number) => Array.from({ length: count }, (_, index) => ({ firstElementChild: { getBoundingClientRect: () => { measured.push(index) } } }))
  const queue: (() => void)[] = []
  layOutBlocksWhenIdle(file(3), step => { queue.push(step) })
  assert.deepEqual(measured, [], "nothing is laid out before the first quiet moment")
  queue.shift()!()
  assert.deepEqual(measured, [0])
  queue.shift()!()
  queue.shift()!()
  assert.deepEqual(measured, [0, 1, 2])
  assert.equal(queue.length, 0, "it asks for no more time once every block is laid out")

  measured.length = 0
  const stop = layOutBlocksWhenIdle(file(3), step => { queue.push(step) })
  queue.shift()!()
  stop()
  queue.shift()!()
  assert.deepEqual(measured, [0])
  assert.equal(queue.length, 0)
  layOutBlocksWhenIdle([], step => { queue.push(step) })
  layOutBlocksWhenIdle([{ firstElementChild: null }], step => { queue.push(step) })
  assert.equal(queue.length, 1, "an empty file asks for nothing")
  queue.shift()!()
})

it("draws a diff as blocks that say how many lines they hold and how wide the file is", async t => {
  const { createServer } = await import("vite")
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom" })
  t.after(() => server.close())
  const { DiffView } = await server.ssrLoadModule("/components/WorkspacePanel.tsx") as typeof import("../src/components/WorkspacePanel")
  const { createElement } = await import("react")
  const { renderToStaticMarkup } = await import("react-dom/server")
  const patch = ["@@ -1,2 +1,110 @@", " first", ...Array.from({ length: 109 }, (_, index) => `+line ${index}`), "@@ -9 +120 @@", "-a much longer line than the others", ""].join("\n")
  const markup = renderToStaticMarkup(createElement(DiffView, { diff: parseUnifiedDiff(patch) }))
  assert.match(markup, /class="workspace-diff" style="--diff-columns:34"><div class="diff-width"><\/div>/)
  assert.deepEqual([...markup.matchAll(/class="diff-block" style="--diff-lines:(\d+)"/g)].map(match => Number(match[1])), [100, 10, 1])
  assert.equal(markup.match(/class="diff-hunk"/g)?.length, 2)
  assert.equal(markup.match(/class="diff-line /g)?.length, 111)
})


it("Files says so when its first read of the checkouts fails, even when it started from the card's list", async t => {
  const { createRequire } = await import("node:module")
  const { JSDOM } = createRequire(import.meta.url)("jsdom")
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/" })
  const cleanup: (() => unknown)[] = [() => window.close()]
  t.after(async () => { for (const close of cleanup.reverse()) await close() })
  let gitFails = false
  const requests: string[] = []
  const globals = {
    window, document: window.document, Event: window.Event, Element: window.Element, HTMLElement: window.HTMLElement,
    Node: window.Node, MutationObserver: window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url: string) => {
      const path = new URL(url, "http://localhost").pathname
      requests.push(path)
      if (path.endsWith("/git/changes")) return Response.json({ files: [{ file: "src/app.ts", status: "modified" }], truncated: false })
      return gitFails ? Response.json({ error: "down" }, { status: 502 })
        : Response.json({ repositories: [{ path: "repositories/acme/widgets", repository: "acme/widgets", branch: "main", dirty: true, ahead: null, upstream: null, lastCommit: null }], truncated: false })
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const { createServer } = await import("vite")
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom" })
  cleanup.push(() => server.close())
  const { api } = await server.ssrLoadModule("/v2-api.ts") as typeof import("../src/v2-api")
  const { WorkspacePanel } = await server.ssrLoadModule("/components/WorkspacePanel.tsx") as typeof import("../src/components/WorkspacePanel")
  const { act, createElement } = await import("react")
  const { createRoot } = await import("react-dom/client")
  // The details card reads the checkouts before Files opens.
  await api.sessionGit("session-files")
  gitFails = true
  requests.length = 0
  const props = {
    session: { id: "session-files", sandboxId: "sandbox", status: "idle", writerEpoch: 1 }, timeline: { items: [], files: [] },
    expanded: false, onExpand() {}, onClose() {}, startInFiles: false, onOpenFile() {}, openTabs: [], onSelectTab() {},
  } as unknown as Parameters<typeof WorkspacePanel>[0]
  const root = createRoot(window.document.querySelector("#root")!)
  cleanup.push(() => act(async () => root.unmount()))
  await act(async () => root.render(createElement(WorkspacePanel, props)))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  assert.ok(requests.includes("/api/sessions/session-files/git/changes"), "the changes are asked for without waiting for the list")
  assert.match(window.document.querySelector('[role="alert"]')?.textContent ?? "", /checkouts could not be loaded/)
  gitFails = false
  const retry = [...window.document.querySelectorAll("button")].find(button => button.textContent?.includes("Retry"))
  await act(async () => { retry?.dispatchEvent(new window.MouseEvent("click", { bubbles: true })) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  assert.equal(window.document.querySelector(".workspace-change-file")?.textContent, "src/app.ts", "Retry reads the list again")
})

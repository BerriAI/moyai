import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import { policy, printArtifact, printDocument, printSandbox, printableMarkup, printedMessage } from "../src/components/artifactPrint"

const { JSDOM } = createRequire(import.meta.url)("jsdom")

test("HTML artifacts print under the same resource policy with their embedded images", () => {
  const image = '<img src="data:image/png;base64,iVBORw0KGgo=">'
  const html = printDocument("Q3 report", "html", "<h1>Report</h1>" + image)
  assert.ok(html.startsWith(policy), "the policy comes before any artifact markup")
  assert.match(html, /<title>Q3 report<\/title>/)
  assert.match(html, /print\(\)/)
  assert.ok(html.endsWith("<h1>Report</h1>" + image))
})

test("Markdown artifacts print as a styled standalone page", () => {
  const html = printDocument("Notes", "markdown", "<h1>Notes</h1><p>Body</p>")
  assert.match(html, /^<!doctype html>/)
  assert.ok(html.indexOf(policy) < html.indexOf("<article>"))
  assert.match(html, /<body><article><h1>Notes<\/h1><p>Body<\/p><\/article><\/body>/)
  assert.match(html, /@page/)
})

test("titles cannot break out of the print document head", () => {
  const html = printDocument(`</title><script>alert("x")</script>`, "markdown", "")
  assert.ok(!html.includes(`</title><script>alert`))
  assert.match(html, /<title>&#60;\/title&#62;&#60;script&#62;alert\(&#34;x&#34;\)&#60;\/script&#62;<\/title>/)
  assert.match(printDocument("", "html", ""), /<title>Artifact<\/title>/)
})

test("printed Markdown drops interactive chrome like copy buttons", () => {
  const { document } = new JSDOM("").window
  const article = document.createElement("article")
  article.innerHTML = '<figure><button>Copy</button><pre>code</pre></figure><p><img src="data:image/png;base64,AA=="></p>'
  assert.equal(printableMarkup(article), '<figure><pre>code</pre></figure><p><img src="data:image/png;base64,AA=="></p>')
  assert.ok(article.querySelector("button"), "the visible article is untouched")
})

test("the print frame is sandboxed and removed once its document reports it printed", () => {
  const window = new JSDOM("<body></body>").window
  const globals = globalThis as unknown as Record<string, unknown>
  const saved = { document: globals.document, addEventListener: globals.addEventListener, removeEventListener: globals.removeEventListener }
  Object.assign(globals, {
    document: window.document,
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
  })
  try {
    printArtifact("Doc", "markdown", "<p>Hi</p>")
    const frame = window.document.querySelector("iframe")!
    assert.equal(frame.getAttribute("sandbox"), printSandbox)
    assert.ok(!printSandbox.includes("allow-same-origin"), "artifact scripts never share Moyai's origin")
    assert.match(frame.srcdoc, /<p>Hi<\/p>/)

    window.dispatchEvent(new window.MessageEvent("message", { data: printedMessage, source: window }))
    assert.ok(frame.isConnected, "messages from other windows are ignored")
    window.dispatchEvent(new window.MessageEvent("message", { data: printedMessage, source: frame.contentWindow }))
    assert.equal(frame.isConnected, false)

    const cancel = printArtifact("Doc", "html", "<p>Again</p>")
    cancel()
    assert.equal(window.document.querySelector("iframe"), null, "closing the viewer removes a pending print frame")
  } finally {
    Object.assign(globals, saved)
    window.close()
  }
})

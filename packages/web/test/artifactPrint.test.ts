import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import {
  frameSandbox, markdownPrintDocument, onPrinted, policy, printMarkdown, printRequest, printViewer, printableMarkup, printedMessage, viewerDocument, viewerHead,
} from "../src/components/artifactPrint"

const { JSDOM } = createRequire(import.meta.url)("jsdom")

function withWindow(run: (window: any) => void) {
  const window = new JSDOM("<body></body>").window
  const globals = globalThis as unknown as Record<string, unknown>
  const saved = { document: globals.document, addEventListener: globals.addEventListener, removeEventListener: globals.removeEventListener }
  Object.assign(globals, {
    document: window.document,
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
  })
  try { run(window) } finally {
    Object.assign(globals, saved)
    window.close()
  }
}

test("the HTML viewer head sets the policy, the artifact title and print support before artifact markup", () => {
  const head = viewerHead("Q3 report")
  assert.ok(head.startsWith(policy))
  assert.match(head, /<title>Q3 report<\/title>/)
  assert.match(head, /@page/)
  // Native functions are captured before artifact scripts can replace them.
  assert.match(head, /const print = window\.print\.bind\(window\), parent = window\.parent/)
  assert.match(head, /addEventListener\("afterprint"/)
  assert.doesNotMatch(head, /addEventListener\("load"/, "the viewer prints only when asked")
  assert.match(head, /image\.loading = "eager"/, "lazy images load before the dialog opens")
})

test("viewed HTML follows the policy and never shares Moyai's origin", () => {
  const page = viewerDocument("index.html", "<h1>Hello</h1>")
  assert.ok(page.startsWith(policy))
  assert.ok(page.endsWith("<h1>Hello</h1>"))
  assert.doesNotMatch(frameSandbox, /allow-same-origin/)
})

test("Markdown prints as a styled standalone page that opens the dialog once loaded", () => {
  const html = markdownPrintDocument("Notes", '<h1>Notes</h1><img src="data:image/png;base64,AA==">')
  assert.match(html, /^<!doctype html>/)
  assert.ok(html.indexOf(policy) < html.indexOf("<article>"))
  assert.match(html, /<body><article><h1>Notes<\/h1><img src="data:image\/png;base64,AA=="><\/article><\/body>/)
  assert.match(html, /addEventListener\("load", start\)/)
})

test("titles cannot break out of the document head", () => {
  const html = markdownPrintDocument(`</title><script>alert("x")</script>`, "")
  assert.ok(!html.includes(`</title><script>alert`))
  assert.match(html, /<title>&#60;\/title&#62;&#60;script&#62;alert\(&#34;x&#34;\)&#60;\/script&#62;<\/title>/)
  assert.match(viewerHead(""), /<title>Artifact<\/title>/)
})

test("printed Markdown drops interactive chrome like copy buttons", () => {
  const { document } = new JSDOM("").window
  const article = document.createElement("article")
  article.innerHTML = '<figure><button>Copy</button><pre>code</pre></figure><p><img src="data:image/png;base64,AA=="></p>'
  assert.equal(printableMarkup(article), '<figure><pre>code</pre></figure><p><img src="data:image/png;base64,AA=="></p>')
  assert.ok(article.querySelector("button"), "the visible article is untouched")
})

test("the HTML viewer is asked to print itself", () => {
  const sent: unknown[] = []
  printViewer({ contentWindow: { postMessage: (data: unknown, origin: string) => sent.push([data, origin]) } } as unknown as HTMLIFrameElement)
  assert.deepEqual(sent, [[printRequest, "*"]])
})

test("only the printing frame's afterprint report counts", () => withWindow(window => {
  const frame = window.document.createElement("iframe")
  window.document.body.append(frame)
  let calls = 0
  const stop = onPrinted(() => frame.contentWindow, () => calls++)
  window.dispatchEvent(new window.MessageEvent("message", { data: printedMessage, source: window }))
  window.dispatchEvent(new window.MessageEvent("message", { data: "other", source: frame.contentWindow }))
  assert.equal(calls, 0)
  window.dispatchEvent(new window.MessageEvent("message", { data: printedMessage, source: frame.contentWindow }))
  assert.equal(calls, 1)
  stop()
  window.dispatchEvent(new window.MessageEvent("message", { data: printedMessage, source: frame.contentWindow }))
  assert.equal(calls, 1)
}))

test("the Markdown print frame is sandboxed and stays until its dialog closes", () => withWindow(window => {
  printMarkdown("Doc", "<p>Hi</p>")
  const frame = window.document.querySelector("iframe")!
  assert.equal(frame.getAttribute("sandbox"), frameSandbox)
  assert.ok(!frameSandbox.includes("allow-same-origin"), "artifact content never shares Moyai's origin")
  assert.match(frame.srcdoc, /<p>Hi<\/p>/)
  assert.doesNotMatch(frame.style.cssText, /visibility/, "an offscreen frame still lays out and loads its images")

  window.dispatchEvent(new window.MessageEvent("message", { data: printedMessage, source: window }))
  assert.ok(frame.isConnected, "messages from other windows are ignored")
  window.dispatchEvent(new window.MessageEvent("message", { data: printedMessage, source: frame.contentWindow }))
  assert.equal(frame.isConnected, false)

  const cancel = printMarkdown("Doc", "<p>Again</p>")
  cancel()
  assert.equal(window.document.querySelector("iframe"), null, "closing the viewer removes a pending print frame")
}))

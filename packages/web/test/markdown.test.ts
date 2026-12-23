import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { Markdown } from "../src/components/Markdown"
import { slackMarkdown } from "../src/components/slackTimeline"
import { captureLinks } from "../src/components/computerMedia"
import { slackVisibleText } from "@moyai/shared"

const render = (text: string, breaks = false) =>
  renderToStaticMarkup(createElement(Markdown, { text, breaks }))

test("renders GFM text with the shared primitives", () => {
  const html = render([
    "**TL;DR:** use `goal_update` on *Session*",
    "",
    "| a | b |\n| - | - |\n| 1 | 2 |",
    "",
    "- [x] shipped",
  ].join("\n"))
  assert.match(html, /<strong>TL;DR:<\/strong>/)
  assert.match(html, /<code>goal_update<\/code>/)
  assert.match(html, /class="table-scroll"><table>/)
  assert.match(html, /checkbox/)
})

test("fenced code gets a language header and a copy action", () => {
  const html = render("```ts\nconst a = 1\n```")
  assert.match(html, /class="code-block"/)
  assert.match(html, /<span>ts<\/span>/)
  assert.match(html, /aria-label="Copy code"/)
  assert.match(html, /<pre><code class="language-ts">const a = 1\n<\/code><\/pre>/)
})

test("external links open in a new tab; relative links stay in the app", () => {
  const html = render("[docs](https://example.com) and [file](/api/x)")
  assert.match(html, /<a href="https:\/\/example.com" target="_blank" rel="noreferrer">docs<\/a>/)
  assert.match(html, /<a href="\/api\/x">file<\/a>/)
})

test("breaks mode keeps chat line breaks without affecting block markdown", () => {
  assert.match(render("one\ntwo", true), /one<br\/>\s*two/)
  assert.doesNotMatch(render("one\ntwo"), /<br\/>/)
})

test("raw HTML stays inert", () => {
  const html = render("<img src=x onerror=alert(1)> stays text")
  assert.doesNotMatch(html, /<img/)
})

test("slackMarkdown keeps the URL that slackVisibleText drops", () => {
  const converted = slackVisibleText(slackMarkdown("see <https://ci.example/run/1|the failing run> &amp; retry"), "U1")
  assert.equal(converted, "see [the failing run](https://ci.example/run/1) & retry")
})

test("markdown images of workspace files and captures resolve inside the session; other paths stay inert", () => {
  const capture = { id: crypto.randomUUID(), kind: "screenshot" as const, createdAt: new Date().toISOString() }
  const html = renderToStaticMarkup(createElement(Markdown, {
    urlTransform: captureLinks("s1", [capture] as never),
    text: [
      "![chart](/workspace/out/chart.png)", "![rel](sandbox:/workspace/a.png)",
      "![spaced](/workspace/chart%20one.png)", "![encoded](/workspace/%2e%2e/etc/passwd)", "![bad](/workspace/%E0%A4%A.png)",
      `![shot](sandbox:/tmp/captures/${capture.id}.png)`, "![escape](/workspace/../etc/passwd)", "![x](javascript:alert(1))",
    ].join("\n\n"),
  }))
  assert.match(html, /src="\/api\/sessions\/s1\/workspace\/image\?file=out%2Fchart.png"/)
  assert.match(html, /src="\/api\/sessions\/s1\/workspace\/image\?file=a.png"/)
  assert.match(html, /src="\/api\/sessions\/s1\/workspace\/image\?file=chart\+one.png"/)
  assert.doesNotMatch(html, /%25/)
  assert.match(html, new RegExp(`src="/api/sessions/s1/computer/media/${capture.id}"`))
  assert.doesNotMatch(html, /etc|passwd|javascript/)
})

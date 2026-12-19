import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { Markdown } from "../src/components/Markdown"
import { slackMarkdown } from "../src/components/slackTimeline"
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

test("workspace images and videos render inline in a session transcript", () => {
  const html = renderToStaticMarkup(createElement(Markdown, {
    sessionId: "s1",
    text: [
      "Saved `/workspace/out/moyai vs.png` and `/workspace/out/chart.png`. Done.",
      "",
      "![demo](sandbox:/workspace/demo.mp4)",
      "",
      "- also `/workspace/out/b.webp`",
      "",
      "[download](/workspace/out/chart.png)",
      "",
      "```\n/workspace/out/chart.png\n```",
    ].join("\n"),
  }))
  const src = (file: string) => `/api/sessions/s1/workspace/media?file=${encodeURIComponent(file)}`.replace(/[?]/g, "\\?")
  // Paths with spaces are not media references.
  assert.doesNotMatch(html, /moyai%20vs/)
  // The sentence stays whole; the preview follows the paragraph.
  assert.match(html, new RegExp(`<code>/workspace/out/chart.png</code>. Done.</p><div class="workspace-media-row"><span class="workspace-media"><a href="${src("out/chart.png")}"`))
  assert.match(html, new RegExp(`<video src="${src("demo.mp4")}" controls="" preload="metadata" aria-label="demo">`))
  assert.match(html, new RegExp(`<li>also <code>/workspace/out/b.webp</code><div class="workspace-media-row"><span class="workspace-media"><a href="${src("out/b.webp")}"`))
  assert.match(html, new RegExp(`<a href="${src("out/chart.png")}">download</a>`))
  // A path inside a fenced block stays text.
  assert.equal(html.match(/<img /g)?.length, 2)
})

test("a path that is also embedded is shown once", () => {
  const html = renderToStaticMarkup(createElement(Markdown, {
    sessionId: "s1", text: "Made `/workspace/out/chart.png`.\n\n![chart](/workspace/out/chart.png)",
  }))
  assert.equal(html.match(/<img /g)?.length, 1)
})

test("workspace paths are left alone without a session", () => {
  const html = render("`/workspace/out/chart.png` ![x](/workspace/out/chart.png)")
  assert.doesNotMatch(html, /workspace\/media/)
})

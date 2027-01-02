import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { createElement } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderToStaticMarkup } from "react-dom/server"
import { Markdown, warmParser, warmParserWhenIdle } from "../src/components/Markdown"
import { loadMarkdown, warmMarkdownIn } from "../src/components/LazyMarkdown"
import { streamedParts, type StreamedParts } from "../src/components/StreamingMarkdown"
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

test("text parsed once is drawn again without parsing, and only for the same settings", () => {
  let parses = 0
  const draw = (text: string, reuse?: string) => renderToStaticMarkup(createElement(Markdown, {
    text, reuse, urlTransform: url => { parses++; return `${url}?${reuse}` },
  }))
  const text = "[the docs](https://example.com/docs)"
  const first = draw(text, "session-1")
  assert.match(first, /href="https:\/\/example.com\/docs\?session-1"/)
  assert.equal(draw(text, "session-1"), first)
  assert.equal(parses, 1, "the second draw reuses the first parse")
  // Links resolve per session, so another session parses the same text for itself.
  assert.match(draw(text, "session-2"), /docs\?session-2"/)
  assert.equal(parses, 2)
  draw(text)
  draw(text)
  assert.equal(parses, 4, "without a name for its settings, text is parsed every time")
  // Old text makes room for new: a million characters stay, and the first reply is no longer among them.
  for (let index = 0; index < 11; index++) draw(`${index} ${"word ".repeat(20_000)}`, "session-1")
  draw(text, "session-1")
  assert.equal(parses, 5)
})

const queries = new QueryClient()
const drawn = new Map<string, string>()
/** What a reply's text draws, without the wrapper `Markdown` puts around it. */
function reply(text: string) {
  let html = drawn.get(text)
  if (html === undefined) {
    html = renderToStaticMarkup(createElement(QueryClientProvider, { client: queries }, createElement(Markdown, { text, mentions: true }))).replace(/^<div class="markdown">/, "").replace(/<\/div>$/, "")
    drawn.set(text, html)
  }
  return html
}

const fence = "```"
const streamedReplies = {
  prose: [
    "# Plan", "", "First paragraph with **bold** text, `code` and a [link](https://example.com/a).", "Same paragraph, next line.", "#hashtag joins it, though a lone # would start a heading", "",
    "Setext title", "===", "", "Second title", "---", "", "#hashtag is text, not a heading", "", "***", "",
    "> A quote that", "runs on lazily", ">", "> - with a list", "", "> A second quote", "", "Hello <@U123ABC|alex> in <#C123ABC|general>, see www.example.com.", "",
    "    indented code", "", "    more of it", "", "Done.", "",
  ].join("\n"),
  lists: [
    "Steps:", "- tight one", "- tight two", "", "- now loose", "", "  with a second paragraph", "", `  ${fence}sh`, "  npm ci", "", "  npm test", `  ${fence}`, "",
    "- last item", "* another list", "", "1. first", "2. second", "   - nested", "", "     deeper text", "3. third", "", "7) starts at seven", "",
    "- [x] shipped", "- [ ] pending", "", "Paragraph after the lists", "2. not a list, it cannot interrupt", "", "-", "", "End.", "",
  ].join("\n"),
  code: [
    "Before the code.", "", `${fence}ts`, "interface Options {", "  [key: string]: unknown", "}", "", "# not a heading", "", "- not a list", "~~~", `${fence}`,
    "Right after, no blank line.", "", "~~~~md", `${fence}js`, "still inside", `${fence}`, "", "| not | a table |", "~~~~", "", `   ${fence}`, "   indented fence", "", `   ${fence}`, "",
    "Text with `inline", "code across lines` and *emphasis", "across lines*.", "",
  ].join("\n"),
  tables: [
    "Intro", "| Check | Before | After |", "| --- | :-: | --: |", "| typecheck | fail | pass |", "| tests | 41 | 44 |", "a row without pipes", "#tag is a row too", "",
    "| a | b |", "| - | - |", "| 1 | 2 |", "# Heading ends the table", "| not | a table |", "", "| lonely | header |", "", "| h |", "| - |", "> quote ends it", "",
  ].join("\n"),
  definitions: [
    "See [the guide] and [another][ref].", "", "A full block before the definitions.", "", "- a list", "", "[the guide]: https://example.com/guide", "",
    "[ref]:", "  https://example.com/ref", "", "After.", "",
  ].join("\n"),
  footnotes: ["A claim[^1] and more.", "", "Second paragraph.", "", "Third paragraph.", "", "[^1]: The source.", "", "End.", ""].join("\n"),
  html: [
    "Opening paragraph.", "", "Second paragraph.", "", "<!-- a comment", "", "that spans a blank line -->", "", "<details>", "<summary>More</summary>", "", "Inside.", "",
    "</details>", "", "After.", "",
  ].join("\n"),
  // Text the parser reads differently at the start of a document than after what came before it.
  afterIndentedCode: "Run this:\n\n    npm install\n\n2. Then start the server\n\n    y\n+\n\n>\n    z\n*\n\nEnd.\n",
  tableHeaderLikeAList: "Totals\n2. b | c\n---|---\n\nAfter.\n\na\n1)\n|-|\n\nEnd.\n",
  openFenceInAList: `- item\n  ${fence}\n  code\n\nNext paragraph\n\nEnd.\n`,
  loneCarriageReturns: `x\n\na\nb\r\rc\n\n- a\n- b\r\rc\n\n${fence}\na\nb\n${fence}\rc\n\nEnd.\n`,
  byteOrderMarks: "a [x]\n\n\uFEFF# b\n\n\uFEFF    c\n\n\uFEFF[x]: /u\n\nEnd.\n",
  emptyItemThenBrackets: "Intro.\n\n-\n[x] done\n\nEnd.\n",
  windows: ["# Title", "", "Para one", "continues.", "", "- a", "- b", "", `${fence}`, "code", "", "more", `${fence}`, "", "\tTabbed code", "", "End"].join("\r\n"),
}

test("a reply drawn in parts while it streams equals the same text drawn once, wherever the stream stops", () => {
  for (const [name, text] of Object.entries(streamedReplies)) {
    // Every chunk size starts at each of its offsets, so a chunk ends at every character, mid-line ones included.
    for (const size of [1, 2, 3, 7, 24, 97]) for (let first = 1; first <= Math.min(size, 7); first++) {
      let parts: StreamedParts | undefined
      for (let end = first; end < text.length + size; end += size) {
        const soFar = text.slice(0, end)
        parts = streamedParts(parts, soFar)
        assert.equal(parts.parts.join(""), soFar)
        assert.equal(parts.parts.map(reply).join("\n"), reply(soFar), `${name}, ${size} characters at a time from ${first}, stopped after ${JSON.stringify(soFar.slice(-40))}`)
      }
    }
  }
})

test("only the unfinished end of a streaming reply is parsed again", () => {
  const section = (n: number) => [
    `## Step ${n}`, "", `A paragraph about step ${n} with a [link](https://example.com/${n}) that wraps onto`, "a second line.", "",
    "- one", "- two", "", `${fence}ts`, `export const step${n} = ${n}`, "", `console.log(step${n})`, fence, "", "| Check | Result |", "| --- | --- |", `| step ${n} | pass |`, "", "",
  ].join("\n")
  const text = Array.from({ length: 30 }, (_, index) => section(index + 1)).join("")
  let parts: StreamedParts | undefined
  let longest = 0
  for (let end = 24; end < text.length + 24; end += 24) {
    const before = parts?.parts.slice(0, -1) ?? []
    parts = streamedParts(parts, text.slice(0, end))
    // A finished part is never cut again, so its parsed form stays in use.
    assert.deepEqual(parts.parts.slice(0, before.length), before)
    longest = Math.max(longest, parts.parts.at(-1)!.length)
  }
  assert.ok(parts!.parts.length > 100, `cut into ${parts!.parts.length} parts`)
  assert.ok(longest < 400, `the part parsed on each addition stays one block long, at most ${longest} of ${text.length} characters`)

  // One long block is searched for an end only as it grows by a quarter, not on each of its lines.
  const lines = Array.from({ length: 400 }, (_, index) => `line ${index}\n`)
  let code: StreamedParts | undefined
  let searches = 0
  for (let count = 1; count <= lines.length; count++) {
    const due: number | undefined = code?.due
    code = streamedParts(code, `${fence}\n${lines.slice(0, count).join("")}`)
    if (code.due !== due) searches++
  }
  assert.equal(code!.parts.length, 1)
  assert.ok(searches < 40, `searched ${searches} times over ${lines.length} lines`)
})

test("a reply that is not growing is drawn whole, and changed text starts over", () => {
  const text = "One.\n\nTwo.\n\nThree.\n"
  // Opened from history, such as a reply that was stopped: parsed once, as a finished one is.
  const opened = streamedParts(undefined, text)
  assert.deepEqual(opened.parts, [text])
  assert.equal(streamedParts(opened, text), opened)
  const grown = streamedParts(opened, text + "\nFour.\n")
  assert.deepEqual(grown.parts, ["One.\n\nTwo.\n\nThree.\n\n", "Four.\n"])
  // Raw HTML draws as bare text, which the space between parts cannot follow, so its reply is not cut.
  let html: StreamedParts | undefined
  for (let end = 1; end <= streamedReplies.html.length; end++) html = streamedParts(html, streamedReplies.html.slice(0, end))
  assert.deepEqual(html!.parts, [streamedReplies.html])
  // A rewrite is not an addition, so nothing cut from the old text is kept.
  assert.deepEqual(streamedParts(grown, "Another answer.\n\nEntirely.\n").parts, ["Another answer.\n\nEntirely.\n"])
})

test("the parts of a streaming reply lay out as one block list", () => {
  const css = readFileSync(new URL("../src/components/markdown.css", import.meta.url), "utf8")
  // Only the wrapper makes a box, so blocks in different parts are neighbours whose margins collapse as usual.
  assert.match(css, /\.markdown-stream > \.markdown \{ display: contents; \}/)
  assert.match(css, /\.markdown-stream \{ display: flow-root; white-space: normal; \}/)
  // Each part's first block would otherwise lose the space above it, as the reply's first block does.
  assert.match(css, /\.markdown-stream > \.markdown ~ \.markdown > :first-child \{ margin-top: \.8em; \}/)
})

test("the parser warms up one short sample per idle step, and not while the reader is interacting", () => {
  const waiting: Array<() => void> = []
  const samples: string[] = []
  let interacting = false
  warmParser(step => waiting.push(step), () => interacting, text => samples.push(text))
  assert.equal(samples.length, 0, "nothing is parsed before the page is idle")
  waiting.shift()!()
  assert.equal(samples.length, 1)
  interacting = true
  waiting.shift()!()
  assert.equal(samples.length, 1, "a touch puts the next sample off")
  assert.equal(waiting.length, 1, "and it is tried again later")
  interacting = false
  for (let steps = 0; waiting.length; steps++) {
    assert.ok(steps < 200, "warming up ends")
    waiting.shift()!()
    assert.equal(waiting.length <= 1, true)
  }
  const total = samples.reduce((sum, text) => sum + text.length, 0)
  assert.ok(total >= 8_000 && total < 9_000, `${total} characters bring the parser up to speed`)
  assert.ok(samples.every(text => text.length < 600), "no sample is long enough to hold up a touch")
  // Between them the samples use what replies use.
  for (const construct of ["**", "## ", "](", "https://", "- ", "1. ", "[x]", "> ", "```", "| ---", "<@U", "<#C", "!["]) {
    assert.ok(samples.some(text => text.includes(construct)), construct)
  }
})

test("the samples go through the parser that replies use", () => {
  let steps = 0
  assert.doesNotThrow(() => warmParser(step => { steps++; step() }, () => false))
  assert.ok(steps > 11)
})

test("warming up waits for the page to load and be idle, and for a second after it was last used", () => {
  const page = (idleCallback: boolean, readyState = "loading") => {
    const listeners = new Map<string, () => void>()
    const timers: Array<{ run: () => void; after: number }> = []
    const idle: Array<(period: { timeRemaining(): number }) => void> = []
    const samples: string[] = []
    const state = { now: 5000, used: -Infinity, listeners, timers, idle, samples, touch: () => { state.used = state.now } }
    warmParserWhenIdle({
      addEventListener: (type: string, listener: () => void) => { listeners.set(type, listener) },
      setTimeout: (run: () => void, after: number) => timers.push({ run, after }),
      performance: { now: () => state.now },
      document: { readyState },
      ...(idleCallback ? { requestIdleCallback: (run: (period: { timeRemaining(): number }) => void) => idle.push(run) } : {}),
    } as never, () => state.used, text => samples.push(text))
    return state
  }
  // An idle period with this many milliseconds left, of which each sample takes ten.
  const period = (state: ReturnType<typeof page>, left: number) => state.idle.shift()!({ timeRemaining: () => left - state.samples.length * 10 })
  const phone = page(true)
  assert.equal(phone.idle.length + phone.timers.length, 0, "nothing is asked for while the page loads")
  phone.listeners.get("load")!()
  assert.equal(phone.idle.length, 1)
  period(phone, 0)
  assert.equal(phone.samples.length, 1)
  phone.now += 5000
  // The touch lands after the next step was asked for.
  phone.touch()
  period(phone, 50)
  assert.equal(phone.samples.length, 1, "a touch puts the next sample off")
  assert.deepEqual([phone.idle.length, phone.timers.map(timer => timer.after)], [0, [1000]], "and the page is left alone for a second")
  phone.now += 999
  phone.timers.shift()!.run()
  assert.deepEqual([phone.idle.length, phone.timers.length], [0, 1], "a second counts from the last use")
  phone.now += 1
  phone.timers.shift()!.run()
  assert.equal(phone.idle.length, 1)
  period(phone, 70)
  assert.deepEqual([phone.samples.length, phone.idle.length], [4, 1], "one idle period takes the samples that fit in it, and the next one the rest")
  phone.touch()
  const before = phone.samples.length
  phone.idle.shift()!({ timeRemaining: () => 50 })
  assert.deepEqual([phone.samples.length - before, phone.idle.length, phone.timers.length], [0, 0, 1], "a period that starts on a touch parses nothing")
  phone.now += 1000
  phone.timers.shift()!.run()
  phone.idle.shift()!({ timeRemaining: () => { if (phone.samples.length === before + 2) phone.touch(); return 50 } })
  assert.deepEqual([phone.samples.length - before, phone.idle.length, phone.timers.length], [2, 0, 1], "a touch during a period ends it")

  // A browser without an idle callback, such as Safari, spaces the samples out with timers.
  const safari = page(false, "complete")
  assert.deepEqual(safari.timers.map(timer => timer.after), [50], "a page that has already loaded starts at once")
  safari.timers.shift()!.run()
  assert.deepEqual([safari.samples.length, safari.timers.map(timer => timer.after)], [1, [50]])
})

test("a touch made before the renderer arrived still puts the warm-up off", async () => {
  const listeners = new Map<string, () => void>()
  const timers: number[] = []
  let idle = 0
  let now = 5000
  warmMarkdownIn({
    addEventListener: (type: string, listener: () => void) => { listeners.set(type, listener) },
    setTimeout: (_: () => void, after: number) => timers.push(after), requestIdleCallback: () => idle++,
    performance: { now: () => now }, document: { readyState: "complete" },
  } as never)
  assert.deepEqual([...listeners.keys()], ["pointerdown", "touchstart", "touchmove", "keydown", "wheel", "scroll"], "the page is watched from the start")
  assert.equal(idle + timers.length, 0, "nothing is parsed before the renderer is here")
  // The tap that opens a conversation is what fetches the renderer here.
  listeners.get("pointerdown")!()
  now += 200
  await loadMarkdown()
  assert.deepEqual([idle, timers], [0, [1000]], "the renderer arrives inside the second after the tap, and the samples wait")
})

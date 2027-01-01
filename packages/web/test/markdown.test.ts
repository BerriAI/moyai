import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { Markdown, warmParser, warmParserWhenIdle } from "../src/components/Markdown"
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
    const state = { now: 5000, listeners, timers, idle, samples }
    warmParserWhenIdle({
      addEventListener: (type: string, listener: () => void) => { listeners.set(type, listener) },
      setTimeout: (run: () => void, after: number) => timers.push({ run, after }),
      performance: { now: () => state.now },
      document: { readyState },
      ...(idleCallback ? { requestIdleCallback: (run: (period: { timeRemaining(): number }) => void) => idle.push(run) } : {}),
    } as never, text => samples.push(text))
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
  for (const type of ["pointerdown", "touchstart", "touchmove", "keydown", "wheel", "scroll"]) {
    phone.now += 5000
    // The touch lands after the next step was asked for.
    phone.listeners.get(type)!()
    period(phone, 50)
    assert.equal(phone.samples.length, 1, `${type} puts the next sample off`)
    assert.deepEqual([phone.idle.length, phone.timers.map(timer => timer.after)], [0, [1000]], "and the page is left alone for a second")
    phone.now += 999
    phone.timers.shift()!.run()
    assert.deepEqual([phone.idle.length, phone.timers.length], [0, 1], "a second counts from the last use")
    phone.now += 1
    phone.timers.shift()!.run()
    assert.equal(phone.idle.length, 1)
  }
  period(phone, 70)
  assert.deepEqual([phone.samples.length, phone.idle.length], [4, 1], "one idle period takes the samples that fit in it, and the next one the rest")
  phone.listeners.get("pointerdown")!()
  const before = phone.samples.length
  phone.idle.shift()!({ timeRemaining: () => { if (phone.samples.length === before + 1) phone.listeners.get("pointerdown")!(); return 50 } })
  assert.deepEqual([phone.samples.length - before, phone.idle.length, phone.timers.length], [0, 0, 1], "a period that starts on a touch parses nothing")
  phone.now += 1000
  phone.timers.shift()!.run()
  phone.idle.shift()!({ timeRemaining: () => { if (phone.samples.length === before + 2) phone.listeners.get("pointerdown")!(); return 50 } })
  assert.deepEqual([phone.samples.length - before, phone.idle.length, phone.timers.length], [2, 0, 1], "a touch during a period ends it")

  // A browser without an idle callback, such as Safari, spaces the samples out with timers.
  const safari = page(false, "complete")
  assert.deepEqual(safari.timers.map(timer => timer.after), [50], "a page that has already loaded starts at once")
  safari.timers.shift()!.run()
  assert.deepEqual([safari.samples.length, safari.timers.map(timer => timer.after)], [1, [50]])
})

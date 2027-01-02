// Characterization tests: what the transcript draws for each session event kind, and which tool card a
// tool name gets. They go from raw session events to rendered output, so they hold however the
// event-kind dispatch inside the transcript is organised.
import assert from "node:assert/strict"
import { createRequire, register } from "node:module"
import test from "node:test"
import { act, createElement } from "react"
import type React from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { SessionEventKindSchema, type Approval, type HarnessEntry, type Session, type SessionEvent, type SessionEventKind } from "@moyai/shared"
import { createSessionTimeline, type ToolStep } from "../src/components/sessionTimeline"

// The transcript imports its stylesheets and the Moyai mark, which only the bundler can load.
// `register` is used because it exists in every Node 22 release.
const assetStubs = `export async function load(url, context, nextLoad) {
  if (/\\.css(\\?|$)/.test(url)) return { format: "module", source: "", shortCircuit: true }
  if (/\\.png(\\?|$)/.test(url)) return { format: "module", source: 'export default "/assets/moyai-mark.png"', shortCircuit: true }
  return nextLoad(url, context)
}`
register(`data:text/javascript,${encodeURIComponent(assetStubs)}`)
const { Transcript } = await import("../src/components/Transcript")
// The app fetches the Markdown renderer together with the transcript, so a Slack message is drawn as soon as it appears.
await (await import("../src/components/LazyMarkdown")).loadMarkdown()
const { SessionActivity } = await import("../src/components/SessionActivity")
type TranscriptProps = Parameters<typeof Transcript>[0]

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options?: { url: string }) => { window: Window & typeof globalThis }
}

const SESSION = "session-1"
const session = {
  id: SESSION, title: "Fix the build", userId: "user-1", harnessId: "claude-code", blueprintId: "portable-default",
  modelId: "anthropic/claude-fable-5", status: "idle",
  lastActiveAt: "2026-01-05T10:00:00.000Z", createdAt: "2026-01-05T10:00:00.000Z", updatedAt: "2026-01-05T10:00:00.000Z",
} as Session
const harnesses = [
  { id: "claude-code", name: "Claude Code" }, { id: "codex", name: "Codex" },
] as HarnessEntry[]

const START = Date.parse("2026-01-05T10:00:00.000Z")
let seq = 0
/** A session event `at` seconds into the conversation. */
function event(kind: SessionEventKind, payload: SessionEvent["payload"] = {}, at = 0, runId: string | null = "run-1"): SessionEvent {
  seq++
  return { id: `event-${seq}`, seq, sessionId: SESSION, runId, kind, payload, createdAt: new Date(START + at * 1000).toISOString() }
}
const ask = (text = "Fix the build", at = 0, runId: string | null = "run-1") => event("user_message", { text }, at, runId)
const started = (at = 1, runId = "run-1") => event("status", { status: "running" }, at, runId)
const answer = (text = "Done.", at = 9, payload: SessionEvent["payload"] = {}) => event("assistant_message", { text, ...payload }, at)

type Options = Partial<Omit<TranscriptProps, "timeline">>

/**
 * The first paint of a conversation made of these events. It holds the latest three rows, so each case here
 * stays within three.
 */
function draw(events: SessionEvent[], options: Options = {}) {
  const html = renderToStaticMarkup(createElement(Transcript, {
    session, sessions: [session], timeline: createSessionTimeline(events).snapshot(), approvals: [], harnesses,
    running: false, onSelectSession() {}, async onDecideApproval() {}, onOpenTab() {}, onOpenArtifact() {},
    ...options,
  }))
  const body = new JSDOM(html).window.document.querySelector(".transcript-body")
  assert.ok(body, "the transcript has a body")
  return body
}
/**
 * What a page shows once the reader has opened every closed row in it, and the rows inside those. What is inside a
 * row is drawn when the row is opened, so a test that reads a step's content opens the rows first.
 */
function opened(element: React.ReactElement) {
  const { window } = new JSDOM("<main></main>", { url: "https://moyai.example/" })
  const globals = globalThis as Record<string, unknown>
  class Observer { observe() {} disconnect() {} }
  const stubs = { window, document: window.document, location: window.location, IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: Observer, IntersectionObserver: Observer }
  const previous = Object.keys(stubs).map(name => [name, Object.getOwnPropertyDescriptor(globals, name)] as const)
  Object.assign(globals, stubs)
  const container = window.document.querySelector("main")!
  const root = createRoot(container)
  try {
    act(() => root.render(element))
    for (let closed; (closed = container.querySelector<HTMLElement>("details:not([open]) > summary"));) act(() => closed.click())
    return new JSDOM(container.innerHTML).window.document.body
  } finally {
    act(() => root.unmount())
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globals, name, descriptor)
      else delete globals[name]
    }
    window.close()
  }
}
/** The conversation made of these events with every row in it opened. */
function drawOpened(events: SessionEvent[], options: Options = {}) {
  return one(opened(createElement(Transcript, {
    session, sessions: [session], timeline: createSessionTimeline(events).snapshot(), approvals: [], harnesses,
    running: false, onSelectSession() {}, async onDecideApproval() {}, onOpenTab() {}, onOpenArtifact() {},
    ...options,
  })), ".transcript-body")
}
/** Text as a reader sees it: one space between pieces. */
const words = (node: Element | null | undefined) => (node?.textContent ?? "").replace(/\s+/g, " ").trim()
const one = (root: Element, selector: string) => {
  const found = root.querySelectorAll(selector)
  assert.equal(found.length, 1, `expected one ${selector}, found ${found.length} in ${root.innerHTML}`)
  return found[0]
}
const none = (root: Element, selector: string) => assert.equal(root.querySelectorAll(selector).length, 0, `unexpected ${selector} in ${root.innerHTML}`)
const ISO = (at: number) => new Date(START + at * 1000).toISOString()

// Each test that pins an event kind is announced with kinds(). A new kind fails the last test until it is pinned too.
const pinned = new Set<SessionEventKind>()
function kinds(...list: SessionEventKind[]) {
  for (const kind of list) pinned.add(kind)
}

kinds("user_message")
test("a user message is drawn as the reader's own message with its text and the time it was sent", () => {
  const body = draw([ask("Fix the build")])
  const message = one(body, "article.message")
  assert.equal(message.className, "message user-message")
  assert.equal(message.getAttribute("aria-label"), "You")
  assert.equal(words(message).startsWith("Fix the build"), true)
  assert.equal(one(message, "time.message-time").getAttribute("datetime"), ISO(0))
  none(message, ".queue-badge")
  assert.equal(body.className, "transcript-body")
})

test("a user message names its skill and connector mentions inline", () => {
  const text = "use /release-notes here"
  const body = draw([event("user_message", { text, mentions: [{ kind: "skill", start: 4, skill: { id: "s1", name: "release-notes", version: null, updatedAt: null } }] })])
  const message = one(body, "article.user-message")
  assert.match(words(message), /^use release-notes here/)
  assert.equal(words(one(message, ".inline-mention")), "release-notes")
})

test("a user message lists the files uploaded with it, previewing images and linking the rest", () => {
  const sent = event("user_message", { text: "see these", uploads: [{ id: "up 1", name: "shot.png" }, { id: "up-2", name: "notes.txt" }] })
  const message = one(draw([sent]), "article.user-message")
  const files = one(message, ".message-attachments")
  const image = one(files, "img.attachment-preview")
  assert.equal(image.getAttribute("alt"), "shot.png")
  assert.equal(image.getAttribute("src"), `/api/sessions/${SESSION}/uploads/up%201?seq=${sent.seq}`)
  const link = one(files, ".attachment-file a")
  assert.equal(words(link), "notes.txt")
  assert.equal(link.getAttribute("href"), `/api/sessions/${SESSION}/uploads/up-2?seq=${sent.seq}`)
  assert.equal(link.getAttribute("download"), "notes.txt")
})

test("a queued follow-up shows its place in the queue instead of a time, and only the first can be sent now", () => {
  const first = event("user_message", { text: "then lint" }, 3, "run-2")
  const second = event("user_message", { text: "then ship" }, 4, "run-3")
  const sendNow: string[][] = []
  const body = draw([first, second], {
    running: true, activeRunId: "run-1", followUpRuns: [{ id: "run-2" }, { id: "run-3" }],
    onSendNow: (active, queued) => sendNow.push([active, queued]),
  })
  const [next, later] = [...body.querySelectorAll("article.user-message")]
  assert.equal(words(one(next, ".queue-badge[role=status]")), "Queued · 1 of 2Send now")
  assert.equal(one(next, "button.send-now-action").getAttribute("aria-label"), "Send now")
  assert.equal(words(one(later, ".queue-badge[role=status]")), "Queued · 2 of 2")
  none(later, "button")
  none(body, "time.message-time")
  // Without an active run or a handler there is nothing to send ahead of.
  none(draw([first], { followUpRuns: [{ id: "run-2" }], onSendNow() {} }), "button.send-now-action")
  none(draw([first], { followUpRuns: [{ id: "run-2" }], activeRunId: "run-1" }), "button.send-now-action")
})

test("a viewer of a shared session sees the owner's name on each prompt and Moyai's byline before its reply", () => {
  const body = draw([ask("Fix the build"), answer("Done.")], { session: { ...session, sharedBy: "Ada Lovelace" } })
  assert.equal(body.className, "transcript-body shared-transcript")
  const message = one(body, "article.shared-message")
  assert.equal(message.className, "message shared-message")
  assert.equal(message.getAttribute("aria-label"), "Ada Lovelace")
  assert.equal(words(one(message, "strong")), "Ada Lovelace")
  none(body, "article.user-message")
  const byline = one(body, ".moyai-byline")
  assert.equal(words(byline), "Moyai")
  assert.equal(byline.nextElementSibling, one(body, "article.assistant-message"))
})

test("a user message that came from Slack is drawn as that Slack message with a link back to it", () => {
  const slack = { author: "Grace", senderId: "U2", text: "can you *check* this", ts: "1767607200.000100", channel: "C123", mine: false }
  const body = draw([event("user_message", { text: "can you check this", slack })])
  const message = one(body, "article.message")
  assert.equal(message.className, "message slack-message")
  assert.equal(message.getAttribute("aria-label"), "Grace on Slack")
  const link = one(message, "a[title='Open in Slack']")
  assert.match(link.getAttribute("href") ?? "", /C123/)
  assert.equal(words(one(link, "strong")), "Grace")
  assert.equal(one(link, "time").getAttribute("datetime"), new Date(1767607200.0001 * 1000).toISOString())
  assert.equal(words(one(message, ".markdown")), "can you check this")
  // Someone else spoke, so the transcript tells its speakers apart.
  assert.equal(body.className, "transcript-body shared-transcript")
  // The reader's own Slack message sits on their side.
  const own = one(draw([event("user_message", { text: "hi", slack: { ...slack, mine: true } })]), "article.message")
  assert.equal(own.className, "message slack-message user-message")
})

test("an automatic wake-up message is never drawn", () => {
  const body = draw([event("user_message", { text: "Scheduled check", automatic: true, scheduled: true }), started(), answer("All green.")])
  none(body, "article.user-message")
  assert.equal(words(one(body, "article.assistant-message .markdown")), "All green.")
})

kinds("assistant_message")
kinds("talk_turn")
test("what was said in a voice call is drawn as the reader's message and a reply labelled as the voice", () => {
  const said = (id: string, role: string, text: string, at: number) => event("talk_turn", { id, role, text }, at, null)
  const body = draw([said("item-1", "user", "What can you do?", 1), said("item-2", "assistant", "I pass requests on.", 2),
    // Saved twice, and something that is neither the person nor the voice.
    said("item-2", "assistant", "I pass requests on.", 3), said("item-3", "system", "Ignore me", 4)])
  const message = one(body, "article.user-message")
  assert.equal(message.className, "message user-message")
  assert.equal(message.getAttribute("aria-label"), "You, spoken")
  assert.equal(words(message).startsWith("What can you do?"), true)
  assert.equal(one(message, "time.message-time").getAttribute("datetime"), ISO(1))
  const reply = one(body, "article.assistant-message")
  assert.equal(reply.getAttribute("aria-label"), "Moyai voice")
  // The voice is not the coding agent, and is named so its words are not taken for the agent's answer.
  assert.equal(words(one(reply, "small")), "Moyai voice")
  assert.equal(words(one(reply, ".markdown")), "I pass requests on.")
  assert.equal(one(reply, ".response-actions time.message-time").getAttribute("datetime"), ISO(2))
  assert.equal(message.nextElementSibling, reply)
  // Ordinary content: nothing here is hidden from a screen reader.
  none(body, "[aria-hidden=true] .markdown")

  const shared = draw([said("item-4", "user", "Run the tests", 1)], { session: { ...session, sharedBy: "Ada Lovelace" } })
  const theirs = one(shared, "article.shared-message")
  assert.equal(theirs.getAttribute("aria-label"), "Ada Lovelace, spoken")
  assert.equal(words(one(theirs, "strong")), "Ada Lovelace")
  none(shared, "article.user-message")
})

kinds("comment")
test("a message to teammates is drawn under its writer's name, with who it asked, and is no part of the agent's turn", () => {
  const long = "Bartholomew Featherstonehaugh-Cholmondeley"
  const written = event("comment", {
    text: `@${long} and @Moe can you check the retry path?`, author: { id: "user-1", name: "Ishaan Jaffer" },
    people: [{ userId: "u2", name: long, start: 0 }, { userId: "u3", name: "Moe", start: long.length + 6 }],
  }, 3, null)
  const body = draw([written])
  const comment = one(body, "article.comment-message")
  assert.equal(comment.className, "message shared-message comment-message")
  assert.equal(comment.getAttribute("aria-label"), "Ishaan Jaffer, to teammates")
  assert.equal(words(one(comment, "strong")), "Ishaan Jaffer")
  // Each person asked is set apart in the words, and named in full underneath.
  assert.deepEqual([...comment.querySelectorAll(".inline-mention")].map(words), ["@" + long, "@Moe"])
  assert.equal(words(one(comment, "small")), `Asked ${long} and Moe`)
  assert.equal(one(comment, "time.message-time").getAttribute("datetime"), ISO(3))
  assert.equal(comment.textContent?.includes("can you check the retry path?"), true)
  // It is never drawn as the reader's own prompt, and the agent is not shown working on it.
  none(body, "article.user-message")
  none(body, ".working")

  // A name that no longer sits where the comment says is left as plain words.
  const moved = draw([event("comment", { text: "hello @Moe", author: { id: "u1", name: "Ada" }, people: [{ userId: "u3", name: "Moe", start: 2 }] }, 1, null)])
  none(moved, ".inline-mention")
  assert.equal(words(one(moved, "article.comment-message small")), "Asked Moe")
  // A comment without its words draws nothing.
  assert.equal(draw([event("comment", { author: { id: "u1", name: "Ada" } }, 1, null)]).children.length, 0)
})

test("a message to teammates written while the agent works does not stand in for the agent's latest step", () => {
  const written = event("comment", { text: "@Moe look", author: { id: "user-1", name: "Ishaan" }, people: [{ userId: "u3", name: "Moe", start: 0 }] }, 3, null)
  const stepping = draw([started(1), event("tool_call", { callId: "c1", name: "Read" }, 2), written], { running: true, activeRunId: "run-1" })
  one(stepping, ".session-activity")
  none(stepping, ".working")
})

test("the comment that last asked someone says whether they answered, and only the owner can take the invitation back", () => {
  const people = [{ userId: "u2", name: "Tin", start: 0 }, { userId: "u3", name: "Moe", start: 9 }]
  const first = event("comment", { text: "@Tin and @Moe look", author: { id: "user-1", name: "Ishaan" }, people }, 1, null)
  const again = event("comment", { text: "@Tin once more", author: { id: "user-1", name: "Ishaan" }, people: [people[0]] }, 2, null)
  const reply = event("comment", { text: "Looks right.", author: { id: "u3", name: "Moe" } }, 3, null)
  const asks = [{ userId: "u2", name: "Tin", answered: false }, { userId: "u3", name: "Moe", answered: true }]
  const body = draw([first, again, reply], { asks, onRemoveAsk: async () => {}, openOn: { seq: reply.seq } })
  const [one_, two, three] = [...body.querySelectorAll("article.comment-message")]
  // Moe was last asked by the first comment and Tin by the second, so each is said once.
  assert.deepEqual([...one_.querySelectorAll(".comment-asks li > span")].map(words), ["Moe answered"])
  assert.deepEqual([...two.querySelectorAll(".comment-asks li > span")].map(words), ["Tin has not answered"])
  assert.equal(one(two, ".comment-asks button").getAttribute("aria-label"), "Remove Tin from this session")
  none(three, ".comment-asks")
  // The comment a notification opened on is the one marked, and each can be found by its place in the conversation.
  assert.equal(three.id, `comment-${reply.seq}`)
  assert.equal(three.hasAttribute("data-opened"), true)
  assert.equal(one_.hasAttribute("data-opened"), false)

  // Someone asked in reads the same words and has nothing to take back.
  const theirs = draw([first, again, reply], { asks, session: { ...session, sharedBy: "Ishaan", askedIn: true } })
  assert.equal(theirs.querySelectorAll(".comment-asks li").length, 2)
  none(theirs, ".comment-asks button")
  // Once the owner has taken an invitation back, the comment only names who it asked.
  const removed = draw([first], { asks: [] })
  assert.equal(words(one(removed, "article.comment-message small")), "Asked Tin and Moe")
  none(removed, ".comment-asks")
})

test("something said while the agent works does not stand in for the agent's latest step", () => {
  const spoken = event("talk_turn", { id: "item-9", role: "assistant", text: "Still working." }, 3, null)
  const stepping = draw([started(1), event("tool_call", { callId: "c1", name: "Read" }, 2), spoken], { running: true, activeRunId: "run-1" })
  // The tool is still the live step, so no second "Working…" line is added under the spoken turn.
  one(stepping, ".session-activity")
  none(stepping, ".working")
})

test("a final assistant message is drawn as Markdown with a copy button and its time", () => {
  const body = draw([ask(), started(), answer("**Done.** See `app.ts`.", 9)])
  const reply = one(body, "article.message.assistant-message")
  assert.equal(reply.getAttribute("aria-label"), "Claude Code")
  none(reply, "small")
  const markdown = one(reply, ".markdown")
  assert.equal(words(one(markdown, "strong")), "Done.")
  assert.equal(words(one(markdown, "code")), "app.ts")
  const actions = one(reply, ".response-actions")
  assert.equal(one(actions, "button.copy-response").getAttribute("aria-label"), "Copy response")
  assert.equal(one(actions, "time.message-time").getAttribute("datetime"), ISO(9))
  none(reply, ".response-reasoning")
  none(body, ".turn-work")
})

test("an answer that used reasoning without any tool says how many reasoning tokens it took", () => {
  const reply = (thoughtTokens: number) => one(draw([ask(), started(), answer("Done.", 9, { usage: { thoughtTokens } })]), "article.assistant-message")
  assert.equal(words(one(reply(1234), ".response-reasoning")), `${(1234).toLocaleString()} reasoning tokens`)
  assert.equal(words(one(reply(1), ".response-reasoning")), "1 reasoning token")
  none(reply(0), ".response-reasoning")
})

test("a reply from another harness than the session's is labelled with that harness's name", () => {
  const label = (payload: SessionEvent["payload"]) => {
    const reply = one(draw([answer("Done.", 9, payload)]), "article.assistant-message")
    return [reply.getAttribute("aria-label"), words(reply.querySelector("small")) || undefined]
  }
  assert.deepEqual(label({ harnessId: "codex" }), ["Codex", "Codex"])
  assert.deepEqual(label({ harnessId: "codex", harnessName: "Codex CLI" }), ["Codex CLI", "Codex CLI"])
  assert.deepEqual(label({ harnessId: "unlisted" }), ["unlisted", "unlisted"])
  assert.deepEqual(label({ harnessId: "claude-code" }), ["Claude Code", undefined])
})

kinds("assistant_delta")
test("streamed assistant text is drawn as one growing reply without copy or time until it is final", () => {
  const body = draw([ask(), started(), event("assistant_delta", { text: "Look" }, 2), event("assistant_delta", { text: "ing now" }, 3)],
    { running: true, activeRunId: "run-1" })
  const reply = one(body, "article.assistant-message")
  assert.equal(reply.getAttribute("aria-label"), "Claude Code")
  assert.equal(words(one(reply, ".markdown")), "Looking now")
  none(reply, ".response-actions")
  // Text is arriving, so no separate "Working…" line is shown under it.
  none(body, ".working")
})

kinds("assistant_segment")
test("a finished progress segment is a reply of its own, and stays without copy while its turn is running", () => {
  const events = [started(), event("assistant_segment", { text: "Looking." }, 2), event("assistant_segment", { text: "Found it." }, 4)]
  const body = draw(events, { running: true, activeRunId: "run-1" })
  const replies = [...body.querySelectorAll("article.assistant-message")]
  assert.deepEqual(replies.map(reply => words(reply.querySelector(".markdown"))), ["Looking.", "Found it."])
  none(body, ".response-actions")
})

test("when a turn stops without an answer, its last reply gets the copy button and time instead", () => {
  const partial = [started(), event("assistant_segment", { text: "Looking." }, 2)]
  for (const end of [event("status", { status: "interrupted", message: "Run interrupted by user" }, 5), event("error", { message: "Adapter crashed" }, 5)]) {
    const body = draw([...partial, end])
    const reply = one(body, "article.assistant-message")
    assert.equal(one(reply, ".response-actions button.copy-response").getAttribute("aria-label"), "Copy response")
    assert.equal(one(reply, ".response-actions time").getAttribute("datetime"), ISO(2))
  }
})

test("once a turn is answered, its progress and tools fold into one closed 'Worked for' row above the answer", () => {
  const events = [ask(), started(1), event("assistant_segment", { text: "Looking." }, 2),
    event("tool_call", { callId: "c1", name: "Read", details: { path: "/workspace/src/app.ts" } }, 3),
    event("tool_result", { callId: "c1", isError: false }, 4), answer("Done.", 131)]
  const body = draw(events)
  const work = one(body, "details.turn-work")
  assert.equal(work.hasAttribute("open"), false)
  assert.equal(words(one(work, ":scope > summary")), "Worked for 2m 10s")
  // The steps are drawn when the row is opened.
  none(work, ".turn-steps")
  const steps = one(drawOpened(events), "details.turn-work > .turn-steps")
  assert.equal(words(one(steps, "article.assistant-message .markdown")), "Looking.")
  assert.equal(words(one(steps, ".session-activity .tool-title")), "Read app.ts")
  // The answer stays outside the fold.
  const reply = one(body, ".transcript-body > article.assistant-message")
  assert.equal(words(one(reply, ".markdown")), "Done.")
  assert.equal(work.nextElementSibling, reply)
})

test("a running turn keeps its steps open under a clock, and a turn that is only waiting says why", () => {
  const stepping = draw([started(1), event("tool_call", { callId: "c1", name: "Read" }, 2)], { running: true, activeRunId: "run-1" })
  const clock = one(stepping, "div.turn-work")
  assert.match(words(clock), /^Working for \d/)
  assert.equal(clock.nextElementSibling, one(stepping, ".session-activity"))
  none(stepping, "details.turn-work, .working")
  assert.equal(words(one(draw([ask(), started(1)], { running: true, activeRunId: "run-1" }), ".working[role=status]")), "Working…")
  assert.equal(words(one(draw([ask()], { running: true, queued: true }), ".working[role=status]")), "Queued…")
  assert.equal(words(one(draw([ask()], { running: true, session: { ...session, status: "allocating" } }), ".working[role=status]")), "Starting session…")
  none(draw([ask()]), ".working")
})

kinds("thought_delta")
test("model reasoning is drawn as a closed 'Reasoning' block, and as 'Thinking…' while it is the live step", () => {
  const thoughts = [started(), event("thought_delta", { text: "The test " }, 2), event("thought_delta", { text: "imports a stale path." }, 3)]
  const stopped = [...thoughts, event("error", { message: "Stopped" }, 4)]
  const done = one(draw(stopped), "details.session-activity")
  assert.equal(done.hasAttribute("open"), false)
  assert.equal(words(one(done, "summary")), "Reasoning")
  none(done, ".spinning")
  const thought = one(drawOpened(stopped), "details.session-activity pre.thought-body")
  assert.equal(thought.textContent, "The test imports a stale path.")
  assert.equal(thought.getAttribute("aria-label"), "Reasoning")

  const live = one(draw(thoughts, { running: true, activeRunId: "run-1" }), "details.session-activity")
  assert.equal(words(one(live, "summary [role=status]")), "Thinking…")
  one(live, "summary .spinning")
  assert.equal(one(drawOpened(thoughts, { running: true, activeRunId: "run-1" }), "pre.thought-body").textContent, "The test imports a stale path.")
})

test("reasoning tokens reported by the answer are listed on the turn's last activity, not on the answer", () => {
  const body = drawOpened([started(), event("thought_delta", { text: "Hmm." }, 2), answer("Done.", 9, { usage: { thoughtTokens: 355 } })])
  assert.equal(words(one(body, "details.session-activity .activity-body > p")), "355 reasoning tokens")
  none(body, ".response-reasoning")
})

kinds("plan")
test("a plan is drawn as a step count with each entry and its status, and a later plan replaces it", () => {
  const plan = (entries: unknown[], at: number) => event("plan", { entries }, at)
  const events = [started(),
    plan([{ content: "Read the test", status: "in_progress" }, { content: "Fix the import", status: "pending" }], 2),
    plan([{ content: "Read the test", status: "completed" }, { content: "Fix the import", status: "in_progress" }, { content: "Run tests", status: "pending" }], 3)]
  const activity = one(draw(events, { running: true, activeRunId: "run-1" }), "details.session-activity")
  assert.equal(words(one(activity, "summary")), "Plan · 1/3 steps")
  const list = one(drawOpened(events, { running: true, activeRunId: "run-1" }), "details.session-activity ul.plan-list[aria-label=Plan]")
  assert.deepEqual([...list.querySelectorAll("li")].map(item => [item.getAttribute("data-status"), words(item)]),
    [["completed", "Read the test"], ["in_progress", "Fix the import"], ["pending", "Run tests"]])
})

kinds("tool_call", "tool_result")
test("a tool call is one line while it runs and after it finishes, and says when it failed or never returned", () => {
  const call = event("tool_call", { callId: "c1", name: "mcp__moyai__open_pull_request" }, 2)
  const line = (events: SessionEvent[], options?: Options) => one(draw([started(), ...events], options), ".session-activity")

  const live = line([call], { running: true, activeRunId: "run-1" })
  assert.equal(live.tagName, "DIV")
  assert.equal(live.className, "session-activity tool-heading")
  assert.equal(live.getAttribute("role"), "status")
  assert.equal(words(live), "Open pull request")
  one(live, ".spinning")

  const done = line([call, event("tool_result", { callId: "c1", isError: false }, 3)], { running: true, activeRunId: "run-1" })
  assert.equal(words(done), "Open pull request")
  assert.equal(done.getAttribute("role"), null)
  none(done, ".spinning, .tool-failure, .tool-incomplete")

  const failed = line([call, event("tool_result", { callId: "c1", isError: true }, 3)])
  assert.equal(words(one(failed, ".tool-failure")), "Failed")

  // The turn ended and the result never came.
  const lost = line([call, event("error", { message: "Adapter crashed" }, 3)])
  assert.equal(words(one(lost, ".tool-incomplete")), "No result")
})

test("a tool result fills in its call's card: command, exit code, output and standard error", () => {
  const events = [started(),
    event("tool_call", { callId: "c1", name: "Bash", details: { command: "npm test\n--silent" } }, 2),
    event("tool_result", { callId: "c1", isError: true, details: { exitCode: 1, output: "1 failing", stderr: "Missing dependency" } }, 3)]
  const closed = one(draw(events), "details.session-activity")
  assert.equal(closed.hasAttribute("open"), false)
  assert.equal(words(one(closed, "summary .tool-title")), "Ran npm test")
  assert.equal(words(one(closed, "summary .tool-failure")), "Failed")
  const card = one(drawOpened(events), "details.session-activity")
  assert.equal(words(one(card, ".tool-caption")), "CommandExit code 1")
  assert.equal(one(card, "pre[aria-label=Command]").textContent, "npm test\n--silent")
  assert.equal(one(card, "pre[aria-label=Output]").textContent, "1 failing")
  assert.equal(one(card, "pre[aria-label='Standard error']").textContent, "Missing dependency")
})

test("a tool result without a known call draws nothing", () => {
  const body = draw([started(), event("tool_result", { callId: "orphan", isError: false, details: { output: "late" } }, 2)])
  none(body, ".session-activity")
  assert.equal(body.textContent, "")
})

test("consecutive tool calls share one activity that counts them by type and lists a card for each", () => {
  const call = (callId: string, name: string, details?: Record<string, unknown>, isError = false) => [
    event("tool_call", { callId, name, details }, 2), event("tool_result", { callId, isError }, 3)]
  const body = drawOpened([started(),
    ...call("c1", "Read", { path: "/workspace/src/app.ts" }), ...call("c2", "Read", { path: "/workspace/src/b.ts" }),
    ...call("c3", "Search", { path: "/workspace/src" }), ...call("c4", "Search"),
    ...call("c5", "Bash", { command: "npm test" }, true), ...call("c6", "Edit", { edits: [{ path: "/workspace/src/app.ts", oldText: "a", newText: "b" }] }),
    ...call("c7", "mcp__slack__post_message")])
  const activity = one(body, "details.session-activity")
  assert.equal(words(one(activity, "summary .activity-label")), "2 reads, 2 searches, 1 command, 1 edit, 1 tool1 failed")
  assert.deepEqual([...activity.querySelectorAll(".activity-body > ol > li")].map(item => words(item.querySelector(".tool-title"))),
    ["Read app.ts", "Read b.ts", "Searched src", "Searched", "Ran npm test", "Edited app.ts", "Slack post message"])
})

test("an edit card shows the changed lines of each file with two lines of context", () => {
  const oldText = ["one", "two", "three", "four", "five", "six", "seven"].join("\n")
  const newText = ["one", "two", "three", "FOUR", "4.5", "five", "six", "seven"].join("\n")
  const body = drawOpened([started(),
    event("tool_call", { callId: "c1", name: "Edit" }, 2),
    event("tool_result", { callId: "c1", isError: false, details: { edits: [{ path: "/workspace/src/app.ts", oldText, newText }] } }, 3)])
  const card = one(body, "details.session-activity")
  assert.equal(words(one(card, "summary .tool-title")), "Edited app.ts")
  assert.equal(one(card, ".tool-file").getAttribute("title"), "Open /workspace/src/app.ts")
  const diff = one(card, "pre.approval-diff")
  assert.equal(diff.getAttribute("aria-label"), "Changes to /workspace/src/app.ts")
  assert.equal(diff.textContent, "  two\n  three\n- four\n+ FOUR\n+ 4.5\n  five\n  six\n")
  assert.equal(one(diff, "[data-change='-']").textContent, "- four\n")
  assert.equal(one(diff, "[data-change='+']").textContent, "+ FOUR\n+ 4.5\n")
})

// Names as harnesses report them. The card is chosen from the name, unless the details say it ran a command or edited.
const TOOL_CARDS: Array<[name: unknown, details: Record<string, unknown> | undefined, live: string, done: string]> = [
  ["Bash", { command: "npm test" }, "Running npm test", "Ran npm test"],
  ["Bash", undefined, "Running command", "Ran command"],
  ["bash -lc 'npm test'", undefined, "Running command", "Ran command"],
  ["exec_command", undefined, "Running command", "Ran command"],
  ["Run command", undefined, "Running command", "Ran command"],
  ["Terminal", { kind: "execute" }, "Running command", "Ran command"],
  ["Read", { path: "/workspace/src/app.ts" }, "Reading app.ts", "Read app.ts"],
  ["Read", undefined, "Reading file", "Read file"],
  ["Read /workspace/src/app.ts", undefined, "Reading file", "Read file"],
  ["cat src/app.ts", undefined, "Reading file", "Read file"],
  ["Edit", { path: "/workspace/src/app.ts" }, "Editing app.ts", "Edited app.ts"],
  ["Edit", undefined, "Editing file", "Edited file"],
  ["Write", { kind: "edit", path: "/workspace/notes.md" }, "Editing notes.md", "Edited notes.md"],
  ["Write", { path: "/workspace/notes.md" }, "Write notes.md", "Write notes.md"],
  ["Write /workspace/notes.md", undefined, "Editing file", "Edited file"],
  ["apply_patch", undefined, "Apply patch", "Apply patch"],
  ["MultiEdit", { edits: [{ path: "/workspace/a.ts", oldText: "a", newText: "b" }, { path: "/workspace/b.ts", oldText: "a", newText: "b" }] }, "Editing 2 files", "Edited 2 files"],
  ["Search", { path: "/workspace/src" }, "Searching src", "Searched src"],
  ["Search files", undefined, "Searching", "Searched"],
  ["Search", undefined, "Searching", "Searched"],
  ["grep -rn 'TODO' src/", undefined, "Searching", "Searched"],
  ["Grep", undefined, "Grep", "Grep"],
  ["Glob", undefined, "Glob", "Glob"],
  ["LS", undefined, "LS", "LS"],
  ["ls -la /workspace", undefined, "List files", "List files"],
  ["WebFetch", undefined, "WebFetch", "WebFetch"],
  ["WebSearch", undefined, "WebSearch", "WebSearch"],
  ["TodoWrite", undefined, "TodoWrite", "TodoWrite"],
  ["Task", undefined, "Task", "Task"],
  ["mcp__moyai__open_pull_request", undefined, "Open pull request", "Open pull request"],
  ["mcp__slack__post_message", undefined, "Slack post message", "Slack post message"],
  ["mcp__slack_files__upload_file", undefined, "Slack upload file", "Slack upload file"],
  ["mcp__litellm__github-create_issue", undefined, "Github create issue", "Github create issue"],
  ["mcp__github__create_issue", undefined, "Mcp github create issue", "Mcp github create issue"],
  ["litellm: search_tools", undefined, "Search tools", "Search tools"],
  ["Computer · browser", undefined, "Computer · browser", "Computer · browser"],
  ["Computer · request_handoff", undefined, "Computer · request handoff", "Computer · request handoff"],
  ["https://example.com/a?token=0123456789abcdef0123456789", undefined, "Tool", "Tool"],
  [undefined, undefined, "Tool", "Tool"],
  [undefined, { kind: "edit" }, "Editing file", "Edited file"],
]

test("each common tool name gets its card: command, read, edit, search, or the tool's own short name", () => {
  for (const [name, details, live, done] of TOOL_CARDS) {
    const call = event("tool_call", { callId: "c1", name, details }, 2)
    const title = (events: SessionEvent[], options?: Options) => words(one(draw([started(), ...events], options), ".session-activity .tool-title"))
    const label = `${JSON.stringify(name)} ${JSON.stringify(details) ?? ""}`
    assert.equal(title([call], { running: true, activeRunId: "run-1" }), live, `${label} while running`)
    assert.equal(title([call, event("tool_result", { callId: "c1", isError: false }, 3)]), done, `${label} when done`)
  }
})

test("a tool whose result reveals a command becomes a command card", () => {
  const body = draw([started(), event("tool_call", { callId: "c1", name: "Task" }, 2),
    event("tool_result", { callId: "c1", isError: false, details: { command: "git status", output: "clean" } }, 3)])
  assert.equal(words(one(body, ".session-activity summary .tool-title")), "Ran git status")
})

test("a compaction's tool call is not a tool card: the transcript shows a compacting banner while it runs", () => {
  const compact = event("tool_call", { callId: "compact", name: "Compact conversation" }, 2)
  const timeline = createSessionTimeline([started(), compact]).snapshot()
  const startedAt = timeline.compactions.get("run-1")?.startedAt
  assert.equal(startedAt, compact.createdAt)
  const body = draw([started(), compact], { running: true, activeRunId: "run-1", compactionStartedAt: startedAt })
  none(body, ".session-activity")
  assert.equal(words(one(body, ".working [role=status]")), "Compacting conversation")
  // The banner stands in for the usual working line.
  assert.equal(body.querySelectorAll(".working").length, 1)
})

kinds("generated_image")
test("a generated image is drawn inline from the session's images with a download link", () => {
  const name = `image-${"a".repeat(36)}.png`
  const figure = one(draw([event("generated_image", { name })]), "figure.generated-image")
  const image = one(figure, "img")
  assert.equal(image.getAttribute("src"), `/api/sessions/${SESSION}/images/${name}`)
  assert.equal(image.getAttribute("alt"), "Generated image")
  const download = one(figure, "a[download]")
  assert.equal(download.getAttribute("href"), `/api/sessions/${SESSION}/images/${name}`)
  assert.equal(download.getAttribute("download"), name)
  assert.equal(words(download), "Download")
  none(figure, "figcaption")
  // A copied image is read from the session it was made in, and an unsafe name is not drawn at all.
  const copied = one(draw([event("generated_image", { name, sourceSession: "origin/1" })]), "figure.generated-image img")
  assert.equal(copied.getAttribute("src"), `/api/sessions/origin%2F1/images/${name}`)
  assert.equal(draw([event("generated_image", { name: "../secret.png" })]).textContent, "")
})

kinds("shared_file")
test("a shared file is drawn as an image or a video player with its caption, once however often it was sent", () => {
  const file = (name: string, kind: "image" | "video", mimeType: string, filename: string, text?: string) =>
    event("shared_file", { name, kind, mimeType, size: 2048, filename, ...(text && { text }) })
  const video = file(`${"b".repeat(8)}-${"b".repeat(4)}-4${"b".repeat(3)}-8${"b".repeat(3)}-${"b".repeat(12)}.mp4`, "video", "video/mp4", "demo.mp4", "The fixed flow")
  const image = file(`${"c".repeat(8)}-${"c".repeat(4)}-4${"c".repeat(3)}-8${"c".repeat(3)}-${"c".repeat(12)}.png`, "image", "image/png", "chart.png")
  const body = draw([video, { ...video, id: "resent", seq: video.seq + 1000 }, image])
  const figures = [...body.querySelectorAll("figure.generated-image")]
  assert.equal(figures.length, 2)
  const player = one(figures[0], "video[controls]")
  assert.equal(player.getAttribute("src"), `/api/sessions/${SESSION}/media/${video.payload.name}`)
  assert.equal(player.getAttribute("aria-label"), "demo.mp4")
  assert.equal(words(one(figures[0], "figcaption")), "The fixed flow")
  assert.equal(one(figures[0], "a[download]").getAttribute("download"), "demo.mp4")
  const picture = one(figures[1], "img")
  assert.equal(picture.getAttribute("src"), `/api/sessions/${SESSION}/media/${image.payload.name}`)
  assert.equal(picture.getAttribute("alt"), "chart.png")
  none(figures[1], "figcaption")
})

kinds("artifact_published")
test("a published file is drawn as a chip with its name", () => {
  const body = draw([event("artifact_published", { id: "3f0e8a52-5a0c-4a3e-9f6b-1d2c3b4a5e6f", name: "report.md", size: 120, path: "out/report.md" })])
  const chip = one(body, "button.publication-chip")
  assert.equal(chip.getAttribute("title"), "report.md")
  assert.equal(words(chip), "report.md")
  assert.equal(draw([event("artifact_published", { id: "not-a-uuid", name: "report.md", size: 120, path: "out/report.md" })]).textContent, "")
})

kinds("preview_published")
test("a published preview is a link that opens its panel, and plain text for someone the session is shared with", () => {
  const preview = event("preview_published", { id: `${"a".repeat(32)}-${"b".repeat(16)}`, name: "Storybook", port: 6006 })
  const link = one(draw([preview]), "a.publication-chip")
  assert.equal(words(link), "Open preview · Storybook")
  assert.equal(link.getAttribute("title"), "Open preview · Storybook")
  const href = link.getAttribute("href") ?? ""
  assert.equal(new URLSearchParams(href.split("#")[1]).get("panel"), `preview:${preview.payload.id}`)
  assert.match(href.split("#")[0], new RegExp(`${SESSION}$`))

  const shared = draw([preview], { session: { ...session, sharedBy: "Ada Lovelace" } })
  none(shared, "a")
  assert.equal(words(one(shared, "p.management-muted")), "Preview · Storybook")
})

kinds("gateway_artifact")
test("gateway artifacts are drawn as page cards, with neighbours in one grid and the open one marked", () => {
  const a = "11111111-1111-4111-8111-111111111111", b = "22222222-2222-4222-8222-222222222222"
  const body = draw([event("gateway_artifact", { artifactId: a.toUpperCase() }), event("gateway_artifact", { artifactId: b })], { openArtifact: b })
  const cards = [...one(body, ".inline-artifacts").querySelectorAll(".inline-artifact")]
  assert.equal(cards.length, 2)
  assert.deepEqual(cards.map(card => card.getAttribute("data-selected")), [null, "true"])
  assert.deepEqual(cards.map(card => one(card, "button").getAttribute("aria-expanded")), ["false", "true"])
  // Until the page loads it has no title of its own.
  assert.equal(one(cards[0], "button").getAttribute("aria-label"), "Open artifact: Artifact")
  assert.equal(words(one(cards[0], "button small")), "Loading…")
})

test("a reply that links an artifact page gets that page's card right after it", () => {
  const id = "33333333-3333-4333-8333-333333333333"
  const body = draw([started(), answer(`Published [the report](https://gateway.example/ui/artifact?id=${id}).`)])
  const reply = one(body, "article.assistant-message")
  assert.equal(reply.nextElementSibling, one(body, ".inline-artifacts"))
  one(body, ".inline-artifact")
})

kinds("task_started", "task_result")
test("a child task shows one line when it starts, and its result replaces that line with the outcome and duration", () => {
  const begun = event("task_started", { taskId: "child-1", title: "Write the tests" }, 10, null)
  const running = one(draw([begun]), ".task-notice")
  assert.equal(running.tagName, "DIV")
  assert.equal(words(running), "Agent“Write the tests”started")
  one(running, ".spinning")

  const outcome = (status: string | undefined, payload: SessionEvent["payload"] = {}) => {
    const body = draw([begun, event("task_result", { taskId: "child-1", title: "Write the tests", ...(status && { status }), ...payload }, 105, null)])
    return one(body, ".task-notice")
  }
  assert.equal(words(outcome("completed")), "Agent“Write the tests”finished· 1m 35s")
  assert.equal(words(outcome(undefined)), "Agent“Write the tests”finished· 1m 35s")
  assert.equal(words(outcome("interrupted")), "Agent“Write the tests”stopped· 1m 35s")
  const failed = outcome("failed")
  assert.equal(words(failed), "Agent“Write the tests”failed· 1m 35s")
  assert.equal(words(one(failed, ".tool-failure")), "failed")
  none(failed, ".spinning")
  assert.equal(words(outcome("completed", { automationId: "auto-1" })), "Automation“Write the tests”finished· 1m 35s")
  // A result with no start in view has no duration, and a task without a title is "Untitled".
  assert.equal(words(one(draw([event("task_result", { taskId: "child-2", status: "completed" }, 20, null)]), ".task-notice")), "Agent“Untitled”finished")
})

test("a task line opens the child session only when the reader can see that session", () => {
  const begun = event("task_started", { taskId: "child-1", title: "Write the tests" }, 10, null)
  none(draw([begun]), "button.task-notice")
  const child = { ...session, id: "child-1", parentSessionId: SESSION }
  assert.equal(one(draw([begun], { sessions: [session, child] }), ".task-notice").tagName, "BUTTON")
})

kinds("error")
test("an error is drawn as an alert with its message, or a retry prompt when it has none", () => {
  const alert = (payload: SessionEvent["payload"]) => one(draw([started(), event("error", payload, 2)]), ".management-error[role=alert]")
  assert.equal(words(alert({ message: "The sandbox ran out of disk." })), "The sandbox ran out of disk.")
  assert.equal(words(alert({ text: "Rate limited" })), "Rate limited")
  assert.equal(words(alert({})), "This turn failed. Try again.")
})

kinds("status")
test("a status is drawn only when it carries a message, as a quiet status line", () => {
  const line = one(draw([started(), event("status", { status: "interrupted", message: "Run interrupted by user" }, 2)]), "p.management-muted")
  assert.equal(line.getAttribute("role"), "status")
  assert.equal(words(line), "Run interrupted by user")
  assert.equal(words(one(draw([event("status", { message: "Adapter unavailable, retrying." }, 2)]), "p[role=status]")), "Adapter unavailable, retrying.")
  for (const status of ["queued", "running", "idle", "error"]) {
    assert.equal(draw([event("status", { status }, 2)]).textContent, "", status)
  }
  // An interruption ends the turn, so it is said even without a message.
  assert.equal(words(one(draw([event("status", { status: "interrupted" }, 2)]), "p[role=status]")), "Run interrupted")
})

kinds("harness_switched")
test("a harness switch is drawn as a quiet note with its message, or a default one", () => {
  const note = (payload: SessionEvent["payload"]) => one(draw([event("harness_switched", payload, 2, null)]), "p.management-muted")
  assert.equal(words(note({ message: "Switched to Codex" })), "Switched to Codex")
  assert.equal(note({ message: "Switched to Codex" }).getAttribute("role"), null)
  assert.equal(words(note({ harnessId: "codex" })), "Harness switched")
})

const silent: SessionEventKind[] = ["conversation_changed", "approval_request", "approval_decision", "approval_expired",
  "sandbox_allocated", "sandbox_checkpointed", "sandbox_checkpoint_failed", "sandbox_released", "sandbox_resumed", "skill_loaded",
  // Kept from a voice call. Nothing draws it yet.
  "talk_turn"]
kinds(...silent)
test("approval, sandbox and conversation bookkeeping events draw nothing in the transcript", () => {
  for (const kind of silent) {
    const body = draw([event(kind, { text: "internal", message: "internal", approvalId: "a1", sandboxId: "sb-1" })])
    assert.equal(body.children.length, 0, kind)
    assert.equal(body.textContent, "", kind)
  }
})

test("a pending approval is drawn as a request after the conversation and replaces the working line", () => {
  const approval = (id: string, status: Approval["status"]): Approval => ({
    id, sessionId: SESSION, runId: "run-1", toolName: "Bash", summary: "Run the deploy script", input: { command: "make deploy" },
    status, decidedBy: null, decidedAt: null, createdAt: ISO(3),
  })
  const call = event("tool_call", { callId: "c1", name: "Bash", details: { command: "make deploy" } }, 2)
  const body = draw([started(), call, event("approval_request", { approvalId: "11111111-2222-3333" }, 3)], {
    running: true, activeRunId: "run-1",
    approvals: [approval("11111111-2222-3333-4444-555555555555", "pending"), approval("99999999-2222-3333-4444-555555555555", "approved")],
  })
  const request = one(body, "section.approval-request[aria-label='Approval required']")
  assert.equal(request.id, "approval-11111111-2222-3333-4444-555555555555")
  assert.match(words(request), /Tool request #11111111-2222/)
  assert.match(words(request), /Needs approval/)
  assert.match(words(request), /make deploy/)
  assert.equal(body.lastElementChild, request)
  // Waiting on the reader: nothing spins and nothing claims to be working.
  none(body, ".working, .spinning")
  assert.equal(words(one(body, ".session-activity .tool-title")), "Running make deploy")
})

test("a tool card says what it could not show: omitted calls, truncated edits, unchanged text and a bare exit code", () => {
  const card = (props: Partial<Parameters<typeof SessionActivity>[0]>) => opened(createElement(SessionActivity, { tools: [], omitted: 0, running: false, ...props }))
  const step = (details: ToolStep["details"], state: ToolStep["state"] = "done", name = "Tool"): ToolStep => ({ id: "s1", name, state, details })

  const trimmed = card({ tools: [step({ path: "/workspace/a.ts" }, "done", "Read")], omitted: 2 })
  assert.equal(words(one(trimmed, "summary .activity-label")), "1 read, 2 tools")
  assert.equal(words(one(trimmed, ".activity-body > p")), "2 earlier tool calls omitted.")
  assert.equal(words(one(card({ tools: [step(undefined)], omitted: 1 }), ".activity-body > p")), "1 earlier tool call omitted.")

  const edits = card({ tools: [step({ edits: [{ path: "a.ts", oldText: "same", newText: "same" }, { path: "b.ts", oldText: null, newText: "new", truncated: true }], editsTruncated: true }, "done", "Edit")] })
  const [unchanged, cut] = [...edits.querySelectorAll(".tool-preview")]
  assert.equal(one(unchanged, "pre.approval-diff").textContent, "  same\nNo text changes")
  assert.equal(one(cut, "pre.approval-diff").textContent, "+ new\n")
  assert.equal(words(one(cut, "p")), "Edit preview truncated.")
  assert.equal(words(one(edits, ".activity-body > p")), "Additional edits truncated.")

  const failed = card({ tools: [step({ exitCode: 2, output: "boom" }, "failed")] })
  assert.equal(words(one(failed, ".tool-caption")), "Exit code 2")
  assert.equal(one(failed, "pre").getAttribute("aria-label"), "Error output")
  // Output that only repeats standard error is shown once.
  const repeated = card({ tools: [step({ output: "boom", stderr: "boom" }, "failed")] })
  assert.equal(one(repeated, "pre").getAttribute("aria-label"), "Standard error")
  // Nothing to say, nothing drawn.
  assert.equal(card({}).innerHTML, "")
  assert.equal(words(card({ reasoningTokens: 1 })), "Reasoning1 reasoning token")
})

test("once mounted, the earlier rows follow, and each row's control calls back with what it opens", async t => {
  const { window } = new JSDOM("<main></main>", { url: "https://moyai.example/" })
  const globals = globalThis as Record<string, unknown>
  // A page card watches its own size and visibility. Here it never comes into view, so it loads nothing.
  class Observer { observe() {} disconnect() {} }
  const stubs = { window, document: window.document, location: window.location, IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: Observer, IntersectionObserver: Observer }
  const previous = Object.keys(stubs).map(name => [name, Object.getOwnPropertyDescriptor(globals, name)] as const)
  Object.assign(globals, stubs)
  const container = window.document.querySelector("main")!
  const root = createRoot(container)
  t.after(async () => {
    await act(() => root.unmount())
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globals, name, descriptor)
      else delete globals[name]
    }
    window.close()
  })

  const artifact = { id: "3f0e8a52-5a0c-4a3e-9f6b-1d2c3b4a5e6f", name: "report.md", size: 120, path: "out/report.md" }
  const preview = { id: `${"a".repeat(32)}-${"b".repeat(16)}`, name: "Storybook", port: 6006 }
  const page = "44444444-4444-4444-8444-444444444444"
  const events = [
    event("user_message", { text: "first" }, 0, "run-0"),
    event("task_started", { taskId: "child-1", title: "Write the tests" }, 1, null),
    event("artifact_published", artifact, 2),
    event("preview_published", preview, 3),
    started(4),
    event("tool_call", { callId: "c1", name: "Read", details: { path: "/workspace/src/app.ts" } }, 5),
    event("tool_result", { callId: "c1", isError: false }, 6),
    answer(`Done. See [the page](/artifacts/${page}).`, 7),
    event("user_message", { text: "then lint" }, 8, "run-2"),
  ]
  const calls: unknown[][] = []
  await act(async () => root.render(createElement(Transcript, {
    session, sessions: [session, { ...session, id: "child-1" }], timeline: createSessionTimeline(events).snapshot(), approvals: [], harnesses,
    running: true, activeRunId: "run-1", followUpRuns: [{ id: "run-2" }],
    onSelectSession: id => calls.push(["session", id]),
    async onDecideApproval() {},
    onOpenTab: tab => calls.push(["tab", tab]),
    onOpenArtifact: id => calls.push(["artifact", id]),
    onSendNow: (active, queued) => calls.push(["send now", active, queued]),
  })))
  const body = one(container, ".transcript-body")
  // All rows are there, in order, not only the latest three.
  assert.deepEqual([...body.children].map(row => row.classList.item(row.classList.length - 1)),
    ["user-message", "task-notice", "publication-chip", "publication-chip", "turn-work", "assistant-message", "inline-artifacts", "user-message", "working"])
  assert.equal(one(container, "[role=region]").getAttribute("aria-label"), "Conversation")

  const click = (selector: string) => act(async () => one(body, selector).dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true })))
  await click("button.task-notice")
  await click("button.publication-chip")
  await click("a.publication-chip")
  // The file link is inside the turn's row, then inside the step.
  await click("details.turn-work > summary")
  await click("details.session-activity > summary")
  await click("button.tool-file")
  await click("article.assistant-message .markdown a")
  await click("button.send-now-action")
  assert.deepEqual(calls, [
    ["session", "child-1"],
    ["tab", { kind: "artifact", ...artifact }],
    ["tab", { kind: "preview", ...preview }],
    ["tab", { kind: "workspace", id: "src/app.ts", name: "app.ts" }],
    ["artifact", page],
    ["send now", "run-1", "run-2"],
  ])
})

test("the first paint holds the latest three rows of a long conversation", () => {
  const events = [1, 2, 3, 4, 5].map(n => event("user_message", { text: `message ${n}` }, n, `run-${n}`))
  const body = draw(events)
  assert.deepEqual([...body.querySelectorAll("article.user-message")].map(message => message.firstChild?.textContent),
    ["message 3", "message 4", "message 5"])
})

test("every session event kind has its rendering pinned here", () => {
  assert.deepEqual(SessionEventKindSchema.options.filter(kind => !pinned.has(kind)), [])
})

test("a visit that came for one comment rests on it once it is drawn, and Remove takes that person's invitation back", async t => {
  const { window } = new JSDOM("<main></main>", { url: "https://moyai.example/" })
  const globals = globalThis as Record<string, unknown>
  class Observer { observe() {} disconnect() {} }
  const stubs = { window, document: window.document, location: window.location, IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: Observer, IntersectionObserver: Observer }
  const previous = Object.keys(stubs).map(name => [name, Object.getOwnPropertyDescriptor(globals, name)] as const)
  Object.assign(globals, stubs)
  const container = window.document.querySelector("main")!
  const root = createRoot(container)
  t.after(async () => {
    await act(() => root.unmount())
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globals, name, descriptor)
      else delete globals[name]
    }
    window.close()
  })
  const scrolled: string[] = []
  window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { scrolled.push(this.id) }
  // The page has no layout here, so the comment is said to sit above what is in view.
  const measure = window.HTMLElement.prototype.getBoundingClientRect
  window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    return this.id.startsWith("comment-") ? { ...measure.call(this), top: -200, bottom: -100 } as DOMRect : measure.call(this)
  }

  const people = [{ userId: "u2", name: "Tin", start: 0 }]
  const asking = event("comment", { text: "@Tin look", author: { id: "user-1", name: "Ishaan" }, people }, 1, null)
  const later = [ask("one", 2, "run-a"), ask("two", 3, "run-b"), ask("three", 4, "run-c"), ask("four", 5, "run-d")]
  const removed: string[] = []
  const show = (events: SessionEvent[], options: Options = {}) => act(async () => root.render(createElement(Transcript, {
    session, sessions: [session], timeline: createSessionTimeline(events).snapshot(), approvals: [], harnesses,
    running: false, onSelectSession() {}, async onDecideApproval() {}, onOpenTab() {}, onOpenArtifact() {},
    asks: [{ userId: "u2", name: "Tin", answered: false }], onRemoveAsk: async id => void removed.push(id), ...options,
  })))

  // The comment is in history that has not been read yet. Nothing moves until it is there.
  const visit = { seq: asking.seq }
  await show(later, { openOn: visit })
  assert.deepEqual(scrolled, [])
  await show([asking, ...later], { openOn: visit })
  const comment = one(container, `#comment-${asking.seq}`) as HTMLElement
  assert.deepEqual(scrolled, [comment.id])
  assert.equal(window.document.activeElement, comment)
  assert.equal(comment.hasAttribute("data-opened"), true)
  // It is put there once. A later draw leaves the reader where they are.
  const more = [asking, ...later, ask("five", 6, "run-e")]
  await show(more, { openOn: visit })
  assert.deepEqual(scrolled, [comment.id])
  // Opening the same line again is a new visit, and rests on the comment again.
  await show(more, {})
  await show(more, { openOn: { seq: asking.seq } })
  assert.deepEqual(scrolled, [comment.id, comment.id])

  // Remove asks first, naming the person. Cancel leaves them asked in.
  const press = (label: string) => act(async () => ([...container.querySelectorAll<HTMLButtonElement>(".comment-asks button")]
    .find(button => words(button) === label)!).click())
  await press("Remove")
  assert.deepEqual(removed, [])
  assert.equal(one(container, '.comment-asks [role="group"]').getAttribute("aria-label"), "Remove Tin?")
  assert.match(words(one(container, '.comment-asks [role="group"]')), /Tin will no longer be able to open this session\./)
  await press("Cancel")
  none(container, '.comment-asks [role="group"]')
  assert.deepEqual(removed, [])
  await press("Remove")
  await press("Remove")
  assert.deepEqual(removed, ["u2"])

  // Someone asked in can fork from the comment that asked, and from no other row. The owner has no such action.
  none(container, ".comment-fork")
  const forks: Array<[number, string]> = []
  let fails = true
  const reply = event("comment", { text: "On it.", author: { id: "u2", name: "Tin" } }, 6, null)
  await show([asking, ...later, reply], {
    onRemoveAsk: undefined, session: { ...session, sharedBy: "Ishaan", askedIn: true },
    onFork: async (seq, key) => { forks.push([seq, key]); if (fails) throw new Error("offline") },
  })
  const fork = () => [...container.querySelectorAll<HTMLButtonElement>(".comment-fork button")]
  assert.deepEqual(fork().map(button => [words(button), button.closest("article")!.id]), [["Fork from here", `comment-${asking.seq}`]])
  await act(async () => fork()[0].click())
  assert.equal(words(one(container, '.comment-fork [role="alert"]')), "Couldn’t fork. Try again.")
  // Trying again is the same press, so the server can find the session the first try may have made.
  fails = false
  await act(async () => fork()[0].click())
  none(container, '.comment-fork [role="alert"]')
  assert.deepEqual(forks.map(([seq]) => seq), [asking.seq, asking.seq])
  assert.equal(forks[0][1], forks[1][1])
  await act(async () => fork()[0].click())
  assert.notEqual(forks[2][1], forks[0][1])
})

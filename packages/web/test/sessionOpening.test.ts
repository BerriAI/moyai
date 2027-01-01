import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { SessionOpening } from "../src/components/SessionOpening"

// Regression for the blank "Opening session…" screen: while a session's
// transcript loads, the pending fallback must sketch the conversation it is
// about to replace instead of leaving the workspace empty.
test("pending session fallback renders a transcript skeleton on the conversation column", () => {
  const markup = renderToStaticMarkup(createElement(SessionOpening))

  // The loading status stays available to assistive technology.
  assert.match(markup, /role="status"/)
  assert.ok(markup.includes("Opening session…"), "keeps the loading announcement")

  // Placeholder rows and the composer silhouette align on the same column
  // the real transcript and composer use.
  assert.match(markup, /class="[^"]*\btranscript-body\b/, "placeholder rows sit on the transcript column")
  assert.match(markup, /class="[^"]*\bcomposer-wrap\b/, "composer silhouette sits on the composer column")
  const rows = markup.match(/\bskeleton-row\b/g) ?? []
  assert.ok(rows.length >= 4, `sketches several transcript rows, got ${rows.length}`)
  assert.match(markup, /\bskeleton-composer\b/, "sketches the composer")

  // The sketch is decoration: hidden from assistive technology and free of
  // anything that could read as a working control or another session's content.
  assert.match(markup, /aria-hidden="true"/)
  assert.doesNotMatch(markup, /<(button|input|textarea|select|a|form|img)[\s/>]/, "renders no interactive or content elements")
})

// Regression for forced-colors mode: the skeleton is drawn with background
// fills, which Windows High Contrast replaces with system colors. Without a
// forced-colors override the opening state turns blank, so the stylesheet
// must outline the marks with a system color there.
test("forced-colors mode keeps the skeleton marks visible without background fills", () => {
  const css = readFileSync(new URL("../src/components/session.css", import.meta.url), "utf8")
  const blocks = [...css.matchAll(/@media \(forced-colors: active\) \{([^]*?)\n\}/g)].map(m => m[1])
  const skeleton = blocks.find(block => block.includes("skeleton-row") && block.includes("skeleton-composer"))
  assert.ok(skeleton, "session.css has a forced-colors override for the skeleton marks")
  assert.match(skeleton, /(border|outline)[^;]*\b(GrayText|CanvasText|ButtonText)\b/, "outlines the marks with a system color")
})

// On a phone a panel takes the whole conversation. Removing the chat with display: none throws its style and layout
// away, so closing the panel had to build the whole transcript again.
test("a panel that covers the chat on a narrow screen keeps the transcript's layout", () => {
  const read = (name: string) => readFileSync(new URL(`../src/components/${name}.css`, import.meta.url), "utf8")
  const session = read("session")
  assert.match(session, /\.workspace > \.chat \{ grid-area: 1 \/ 1; \}/, "the chat names its cell, so a panel can share it")
  assert.match(session, /\.workspace \{[^}]*--chat-covered: flex;/)
  assert.match(session, /@supports not \(content-visibility: hidden\) \{\s*\.workspace \{ --chat-covered: none; \}\s*\}/,
    "a browser that cannot skip drawing the chat removes it as before")
  const covers = [
    ["workspace", ".workspace:has(> .workspace-panel, > .artifact-panel-slot:not([hidden])) .chat", ".workspace > :is(.workspace-panel, .artifact-panel-slot)"],
    ["computer", ".workspace:has(.computer-panel) .chat", ".workspace > .computer-panel"],
    ["artifacts", ".workspace:has(.artifact-viewer) .chat", ".workspace > .artifact-viewer"],
  ]
  for (const [sheet, chat, panel] of covers) {
    const css = read(sheet)
    const rule = (selector: string) => css.split("\n").find(line => line.trim().startsWith(selector + " {"))
    assert.match(rule(chat) ?? "", /\{ display: var\(--chat-covered\); content-visibility: hidden; \}/, `${sheet}.css keeps the covered chat laid out`)
    assert.match(rule(panel) ?? "", /\{ grid-area: 1 \/ 1; z-index: 1; \}/, `${sheet}.css puts the panel over the chat's cell`)
  }
})

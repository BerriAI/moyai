import assert from "node:assert/strict"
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

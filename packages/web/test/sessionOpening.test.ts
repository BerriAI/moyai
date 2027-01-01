import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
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

// Regression for slow long conversations: Chromium cannot tell which elements a rule with :has() may newly match when
// its last part fits any element, so it styles the whole page again on every insertion. Each history step, streamed
// word and keystroke then pays for every element in the conversation.
test("no rule with :has() ends in a part that fits any element", () => {
  const source = new URL("../src/", import.meta.url)
  const sheets = readdirSync(source, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".css"))
  assert.ok(sheets.length > 20, "reads the app's stylesheets")
  /** Splits at the separators that sit outside every pair of brackets. */
  const split = (text: string, separator: RegExp) => {
    const parts = [""]
    let depth = 0
    for (const char of text) {
      if ("([".includes(char)) depth++
      if (")]".includes(char)) depth--
      if (!depth && separator.test(char)) parts.push("")
      else parts[parts.length - 1] += char
    }
    return parts.map(part => part.trim()).filter(Boolean)
  }
  const unkeyed = sheets.flatMap(name => {
    const css = readFileSync(new URL(name, source), "utf8").replace(/\/\*[^]*?\*\//g, "")
    return [...css.matchAll(/([^{};]+)\{/g)].flatMap(rule => split(rule[1], /,/))
      .filter(selector => !selector.startsWith("@") && selector.includes(":has("))
      .filter(selector => {
        let subject = split(selector, /[\s>+~]/).at(-1)!
        // What a part must not be, or must contain, does not say what it is.
        for (let next = ""; next !== subject;) [next, subject] = [subject, subject.replace(/:(not|has)\((?:[^()]|\([^()]*\))*\)/g, "")]
        return !/(^|[(,\s])[a-z]|[.#\[]/i.test(subject.replace(/::?[\w-]+(?!\()/g, ""))
      }).map(selector => `${name}: ${selector}`)
  })
  assert.deepEqual(unkeyed, [])
})

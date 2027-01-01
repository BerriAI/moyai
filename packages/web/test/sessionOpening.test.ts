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

/** Every block of declarations in the app's stylesheets, with its full selector (nesting written out). Strings are blanked. */
function styleRules() {
  const rules: Array<{ file: string; selectors: string[]; media: string; declarations: Map<string, string> }> = []
  const files = ["../src", "../ui"].flatMap(root => readdirSync(new URL(root, import.meta.url), { recursive: true, encoding: "utf8" })
    .filter(name => name.endsWith(".css")).map(name => `${root}/${name}`))
  for (const file of files) {
    const css = readFileSync(new URL(file, import.meta.url), "utf8").replace(/\/\*[^]*?\*\//g, "").replace(/"[^"]*"|'[^']*'/g, '""')
    const open: Array<{ selectors?: string[]; media: string; declarations: Map<string, string> }> = []
    let text = ""
    for (const char of css) {
      if (char === "{") {
        const prelude = text.trim()
        const parent = open.at(-1)
        const inside = parent?.selectors ?? [""]
        open.push(prelude.startsWith("@")
          ? { selectors: parent?.selectors, media: `${parent?.media ?? ""} ${prelude}`, declarations: new Map() }
          : { media: parent?.media ?? "", declarations: new Map(), selectors: inside.flatMap(outer => prelude.split(",").map(part =>
            part.includes("&") ? part.trim().replaceAll("&", outer) : `${outer} ${part.trim()}`.trim())) })
        text = ""
      } else if (char === ";" || char === "}") {
        const [name, ...value] = text.split(":")
        if (value.length) open.at(-1)?.declarations.set(name.trim(), value.join(":").trim())
        text = ""
        if (char === "}") {
          const rule = open.pop()
          if (rule?.selectors && rule.declarations.size) rules.push({ file, selectors: rule.selectors, media: rule.media, declarations: rule.declarations })
        }
      } else text += char
    }
  }
  return rules
}
const pseudoElement = /::?(before|after)$/

// Safari works out a ::before and an ::after style for every element that a rule for them matches, whether or not
// either is drawn. Rules matching all of them took over a third of the time of every restyle of a long conversation.
test("no rule is written for the ::before or ::after of every element", () => {
  const rules = styleRules()
  assert.ok(rules.length > 1000, "reads the app's stylesheets")
  // Alone or under any ancestor. After a child or sibling combinator it only reaches the elements named before it.
  const universal = rules.flatMap(rule => rule.selectors.filter(selector => /(^|\s)\*?::?(before|after)$/.test(selector.replace(/\s*([>+~])\s*/g, "$1")))
    .map(selector => `${rule.file}: ${selector}`))
  assert.deepEqual(universal, [])
  const reset = rules.find(rule => rule.file.endsWith("/style.css") && rule.selectors.includes("*") && rule.declarations.has("box-sizing"))
  assert.equal(reset?.declarations.get("box-sizing"), "border-box", "elements keep the border-box reset")
})

test("pseudo-elements carry what the reset for every element no longer gives them", () => {
  const rules = styleRules()
  const drawn = rules.filter(rule => rule.selectors.some(selector => pseudoElement.test(selector)))
  assert.ok(drawn.length > 10, "finds the pseudo-element rules")
  // With a border or padding and a size, the box is only the stated size when it is a border box. Checked block by block.
  const sized = drawn.filter(rule => {
    const names = [...rule.declarations].filter(([, value]) => !/^(none|0[a-z%]*(\s+0[a-z%]*)*)$/.test(value)).map(([name]) => name)
    return names.some(name => /^((min-|max-)?(width|height|inline-size|block-size)|flex|flex-basis)$/.test(name))
      && names.some(name => /^(border(-(top|right|bottom|left|block|inline)(-(start|end))?)?(-width)?|padding(-.+)?)$/.test(name))
  })
  assert.ok(sized.some(rule => rule.selectors.includes(".details-harness::after")), "finds the status dot on a child session's harness")
  for (const rule of sized) assert.equal(rule.declarations.get("box-sizing"), "border-box", `${rule.file}: ${rule.selectors.join(", ")}`)
  // One that moves is named where reduced motion stops everything else.
  const still = rules.find(rule => rule.file.endsWith("/style.css") && /prefers-reduced-motion:\s*reduce/.test(rule.media) && rule.declarations.get("animation") === "none !important")
  assert.ok(still?.selectors.includes("*"), "style.css stops motion for every element")
  assert.equal(still?.declarations.get("transition"), "none !important")
  const moving = drawn.filter(rule => [...rule.declarations].some(([name, value]) => /^(animation|animation-name|transition|transition-property)$/.test(name) && !value.startsWith("none")))
    .flatMap(rule => rule.selectors.filter(selector => pseudoElement.test(selector)).map(selector => selector.split(/[\s>+~]/).at(-1)!))
  assert.ok(moving.includes(".talk-orb::before"), "finds the moving highlights of the Talk orb")
  for (const selector of moving) assert.ok(still?.selectors.includes(selector), `reduced motion stops ${selector}`)
})

/** Every selector in the app's stylesheets, with comments removed and comma lists split. */
function stylesheetSelectors() {
  const selectors: { file: string; selector: string }[] = []
  for (const root of ["../src", "../ui"]) {
    const files = readdirSync(new URL(root, import.meta.url), { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".css"))
    for (const name of files) {
      const css = readFileSync(new URL(`${root}/${name}`, import.meta.url), "utf8").replace(/\/\*[^]*?\*\//g, "")
      for (const [, prelude] of css.matchAll(/([^{};]+)\{/g)) {
        if (prelude.trim().startsWith("@")) continue
        for (const selector of splitOutsideBrackets(prelude, char => char === ",")) selectors.push({ file: name, selector: selector.trim() })
      }
    }
  }
  return selectors
}

function splitOutsideBrackets(text: string, separates: (char: string) => boolean) {
  const parts: string[] = []
  let depth = 0, part = ""
  for (const char of text) {
    if (char === "(" || char === "[") depth++
    if (char === ")" || char === "]") depth--
    if (depth === 0 && separates(char)) { if (part) parts.push(part); part = "" } else part += char
  }
  if (part) parts.push(part)
  return parts
}

// Regression for menus, pickers and the details card opening slowly over a long conversation. The browser keeps one
// list of what to restyle after any :has() that sits before the last part of a selector, shared by every such rule.
// A rule there that ends in a bare tag puts "every span" or "every p" on that list, so a tap that changes any state
// named in a :has() restyles each of them in the conversation, under every element such a rule starts from.
test("a selector with :has() before its last part ends in a class, id or attribute", () => {
  const selectors = stylesheetSelectors()
  assert.ok(selectors.some(({ selector }) => selector.includes(":has(")), "the stylesheets were read")
  const broad = selectors.filter(({ selector }) => {
    const parts = splitOutsideBrackets(selector, char => /[\s>+~]/.test(char))
    const last = parts.pop() ?? ""
    if (!parts.some(part => part.includes(":has("))) return false
    // What :not() names is what the element is not, so it gives the browser nothing to look for.
    let positive = "", depth = 0
    for (let at = 0; at < last.length; at++) {
      if (depth === 0 && last.startsWith(":not(", at)) { depth = 1; at += 4; continue }
      if (depth > 0) { if (last[at] === "(") depth++; if (last[at] === ")") depth--; continue }
      positive += last[at]
    }
    return !/[.#[]/.test(positive)
  })
  assert.deepEqual(broad.map(({ file, selector }) => `${file}: ${selector}`), [])
})

// Regression for the details card: giving the workspace its position only while the card is open made every tap on
// the card's button rework the paint of the whole conversation.
test("opening the details card does not change how the workspace itself is positioned", () => {
  const details = readFileSync(new URL("../src/components/details.css", import.meta.url), "utf8")
  assert.match(details, /^\.workspace \{ position: relative; \}$/m, "the workspace is always positioned")
  for (const css of [details, readFileSync(new URL("../src/mobile.css", import.meta.url), "utf8")]) {
    for (const [, body] of css.matchAll(/\.workspace\.details-open \{([^}]*)\}/g)) assert.doesNotMatch(body, /\bposition:/)
  }
})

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
    ["workspace", ".workspace > .chat:has(~ .workspace-panel, ~ .artifact-panel-slot:not([hidden]))", ".workspace > :is(.workspace-panel, .artifact-panel-slot)"],
    ["computer", ".workspace > .chat:has(~ .computer-panel)", ".workspace > .computer-panel"],
    ["artifacts", ".workspace > .chat:has(~ .artifact-viewer)", ".workspace > .artifact-viewer"],
  ]
  for (const [sheet, chat, panel] of covers) {
    const css = read(sheet)
    const rule = (selector: string) => css.split("\n").find(line => line.trim().startsWith(selector + " {"))
    assert.match(rule(chat) ?? "", /\{ display: var\(--chat-covered\); content-visibility: hidden; \}/, `${sheet}.css keeps the covered chat laid out`)
    assert.match(rule(panel) ?? "", /\{ grid-area: 1 \/ 1; z-index: 1; \}/, `${sheet}.css puts the panel over the chat's cell`)
  }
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

/** The app's own stylesheets. */
function stylesheets() {
  const sheets = ["../src/", "../ui/"].flatMap(folder => {
    const at = new URL(folder, import.meta.url)
    return readdirSync(at, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".css")).map(name => new URL(name, at))
  })
  assert.ok(sheets.some(sheet => sheet.pathname.endsWith("/theme.css")) && sheets.some(sheet => sheet.pathname.endsWith("/session.css")), "finds the app's stylesheets")
  return sheets
}

/** Every style rule's selectors in a stylesheet, with nested rules joined to their parents. */
function selectorsIn(css: string) {
  const out: string[] = []
  const open: { selectors: string[]; skip: boolean }[] = []
  let text = ""
  for (const part of css.replace(/\/\*[^]*?\*\//g, "").split(/([{};])/)) {
    if (part === ";") text = ""
    else if (part === "}") { open.pop(); text = "" }
    else if (part !== "{") text = part.trim()
    else {
      const parent = open.at(-1) ?? { selectors: [""], skip: false }
      const atRule = text.startsWith("@")
      const own = atRule || parent.skip ? [] : splitTop(text.replace(/\s+/g, " "), ",")
      const selectors = own.length ? parent.selectors.flatMap(above => own.map(below => (below.includes("&") ? below.replaceAll("&", above) : `${above} ${below}`).trim())) : parent.selectors
      if (own.length) out.push(...selectors)
      open.push({ selectors, skip: parent.skip || /^@(keyframes|font-face|property|theme)\b/.test(text) })
      text = ""
    }
  }
  return out
}

/** Splits at the separator wherever it sits outside brackets. A space also splits at the other combinators, which stay on the piece they lead. */
function splitTop(text: string, separator: "," | " ") {
  const out: string[] = []
  let depth = 0, piece = ""
  for (const char of separator === " " ? text.replace(/\s*([>+~])\s*/g, " $1") : text) {
    if (char === "(" || char === "[") depth++
    if (char === ")" || char === "]") depth--
    if (char === separator && !depth) { out.push(piece); piece = "" } else piece += char
  }
  return [...out, piece].map(item => item.trim()).filter(Boolean)
}

/** The arguments of every pseudo-class of this name in the text, and the text without them. */
function pseudoArguments(text: string, name: string) {
  const found: string[] = []
  let rest = ""
  for (let at = 0; at < text.length;) {
    if (!text.startsWith(`:${name}(`, at)) { rest += text[at++]; continue }
    let end = at + name.length + 2
    for (let depth = 1; depth && end < text.length; end++) depth += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0
    found.push(text.slice(at + name.length + 2, end - 1))
    at = end
  }
  return { found, rest }
}

/** Whether a compound names what it styles by class, id or attribute, which is what keeps the set of elements it can reach small. */
function named(compound: string): boolean {
  let { rest } = pseudoArguments(compound, "has")
  rest = pseudoArguments(rest, "not").rest
  const lists = [...pseudoArguments(rest, "is").found, ...pseudoArguments(rest, "where").found]
  rest = pseudoArguments(pseudoArguments(rest, "is").rest, "where").rest
  return /[.#[]/.test(rest) || lists.some(list => splitTop(list, ",").every(item => named(splitTop(item, " ").at(-1)!)))
}

// Regression for typing lag in a long conversation. The browser keeps one list of what to restyle when any
// :has() on the page is checked again, and it checks them on every keystroke and on every element a reply adds.
// A rule whose :has() sat on an ancestor of an element named only by its tag put every such element on that
// list, so each keystroke restyled every span and paragraph in the conversation. A :has() on one of the
// containers the conversation sits in also made the browser search everything inside it each time. A rule may
// still do that while a rare state lasts, by asking for that state's mark before the :has().
test("no :has() rule can make a keystroke restyle or search the whole conversation", () => {
  const containers = [":root", "html", "body", "#root", ".app", ".main", ".conversation", ".workspace", ".chat", ".transcript-wrap", ".transcript", ".transcript-body"]
  // Marks the app sets only for a state that does not last. The browser tries them before the :has() that follows.
  const marks = ["[data-talking]"]
  const sheets = stylesheets()
  let checked = 0
  for (const sheet of sheets) for (const selector of selectorsIn(readFileSync(sheet, "utf8"))) {
    if (!selector.includes(":has(")) continue
    checked++
    const compounds = splitTop(selector, " ")
    const where = `${sheet.pathname.split("/").at(-1)}: ${selector}`
    compounds.forEach((compound, index) => {
      if (!compound.includes(":has(")) return
      const subject = index === compounds.length - 1
      if (!subject) assert.ok(named(compounds.at(-1)!), `${where}\nends in an element with no class, id or attribute after a :has(), so every such element is restyled whenever any :has() is checked`)
      const outer = pseudoArguments(pseudoArguments(compound, "has").rest, "not").rest
      if (!outer.match(/:root|[.#]?[a-z][\w-]*/gi)?.some(name => containers.includes(name))) return
      // `.chat[data-talking]:not(:has(...))` is only searched while the chat carries that mark.
      if (marks.some(mark => compound.split(":")[0].includes(mark))) return
      assert.ok(subject, `${where}\nputs :has() on a page container that is not the element being styled, so every check searches the page for what to restyle`)
      for (const argument of pseudoArguments(compound, "has").found.flatMap(list => splitTop(list, ","))) assert.match(argument, /^[>+~]/, `${where}\nsearches everything inside a page container; start the :has() argument with >, + or ~`)
    })
  }
  assert.ok(checked, "finds the :has() rules to check")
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

// Regression for the details card: giving the workspace its position only while the card is open made every tap on
// the card's button rework the paint of the whole conversation.
test("opening the details card does not change how the workspace itself is positioned", () => {
  const details = readFileSync(new URL("../src/components/details.css", import.meta.url), "utf8")
  assert.match(details, /^\.workspace \{ position: relative; \}$/m, "the workspace is always positioned")
  for (const css of [details, readFileSync(new URL("../src/mobile.css", import.meta.url), "utf8")]) {
    for (const [, body] of css.matchAll(/\.workspace\.details-open \{([^}]*)\}/g)) assert.doesNotMatch(body, /\bposition:/)
  }
})

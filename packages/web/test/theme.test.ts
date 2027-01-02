import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import test from "node:test"
import { theme, themeTokens } from "../ui/lib/theme"

const { JSDOM } = createRequire(import.meta.url)("jsdom")

const css = readFileSync(new URL("../ui/theme.css", import.meta.url), "utf8")
const block = (selector: string) => {
  const start = css.indexOf(`\n${selector} {`)
  assert.notEqual(start, -1, `${selector} block in theme.css`)
  return css.slice(start, css.indexOf("\n}", start) + 2)
}
// The token rules the app ships, without the Tailwind at-rules jsdom cannot read.
const shipped = `${block(":root")}\n${block('html[data-theme="light"]')}`
const ui = { theme }

function withApp(run: (app: { appearance(value: "light" | "dark"): void; token(name: string): string; document: any }) => void) {
  const window = new JSDOM(`<!doctype html><html data-theme="dark"><head><meta name="theme-color" content="#191a1d"></head><body></body></html>`).window
  const globals = globalThis as unknown as Record<string, unknown>
  const saved = { document: globals.document, getComputedStyle: globals.getComputedStyle }
  Object.assign(globals, { document: window.document, getComputedStyle: window.getComputedStyle.bind(window) })
  const root = window.document.documentElement
  try {
    run({
      document: window.document,
      appearance: (value) => { root.dataset.theme = value },
      token: (name) => window.getComputedStyle(root).getPropertyValue(name).trim(),
    })
  } finally {
    Object.assign(globals, saved)
    window.close()
  }
}

// jsdom applies the last matching rule and ignores specificity, so these tests load the shipped sheet first, as the app does.
function loadShippedTheme(document: any) {
  const style = document.createElement("style")
  style.textContent = shipped
  document.head.append(style)
}

test("a plugin changes the accent colour in light and dark, and removing it restores the default look", () => {
  withApp(({ appearance, token, document }) => {
    loadShippedTheme(document)
    assert.equal(token("--ui-accent"), "#8794ff")
    const remove = ui.theme({ "--ui-accent": "#ff0066" })
    assert.equal(token("--ui-accent"), "#ff0066")
    appearance("light")
    assert.equal(token("--ui-accent"), "#ff0066")
    // Tokens the plugin did not name keep the shipped value.
    assert.equal(token("--ui-primary"), "#0117be")
    remove()
    assert.equal(token("--ui-accent"), "#0117be")
    appearance("dark")
    assert.equal(token("--ui-accent"), "#8794ff")
    assert.equal(document.getElementById("moyai-theme-overrides"), null)
  })
})

test("a token can differ by appearance, and an override for one appearance leaves the other alone", () => {
  withApp(({ appearance, token, document }) => {
    loadShippedTheme(document)
    const remove = ui.theme({ "--ui-accent": { light: "#aa0044", dark: "rgb(255 120 160 / .9)" }, "--ui-primary": { dark: "#7c3aed" } })
    assert.equal(token("--ui-accent"), "rgb(255 120 160 / .9)")
    assert.equal(token("--ui-primary"), "#7c3aed")
    appearance("light")
    assert.equal(token("--ui-accent"), "#aa0044")
    assert.equal(token("--ui-primary"), "#0117be")
    // Each rule outranks the shipped `:root` and light rules, so a stylesheet that loads later cannot undo an override.
    const rules = [...document.getElementById("moyai-theme-overrides").sheet.cssRules]
    assert.deepEqual(rules.map((rule: any) => rule.selectorText), ['html:root:not([data-theme="light"])', 'html:root[data-theme="light"]'])
    remove()
  })
})

test("later calls win token by token and each call is removed on its own", () => {
  withApp(({ appearance, token, document }) => {
    loadShippedTheme(document)
    const first = ui.theme({ "--ui-accent": { light: "#111111", dark: "#222222" }, "--ui-radius": "4px" })
    const second = ui.theme({ "--ui-accent": "#333333" })
    assert.equal(token("--ui-accent"), "#333333")
    assert.equal(token("--ui-radius"), "4px")
    appearance("light")
    assert.equal(token("--ui-accent"), "#333333")
    first()
    first()
    assert.equal(token("--ui-accent"), "#333333")
    assert.equal(token("--ui-radius"), "8px")
    second()
    assert.equal(token("--ui-accent"), "#0117be")
  })
})

test("the browser chrome colour follows a canvas override", () => {
  withApp(({ document }) => {
    loadShippedTheme(document)
    const meta = document.querySelector('meta[name="theme-color"]')
    const remove = ui.theme({ "--ui-canvas": "#101820" })
    assert.equal(meta.getAttribute("content"), "#101820")
    remove()
    assert.equal(meta.getAttribute("content"), "#0b0c10")
  })
})

test("unknown tokens and unsafe values are refused and change nothing", () => {
  withApp(({ token, document }) => {
    loadShippedTheme(document)
    const refuse = (overrides: unknown, message: RegExp) => assert.throws(() => ui.theme(overrides as never), (error) => error instanceof TypeError && message.test(error.message))
    refuse({ "--ui-topbar-height": "0px" }, /unknown token/)
    refuse({ "--color-primary": "#fff" }, /unknown token/)
    refuse({ "color": "red" }, /unknown token/)
    refuse({ "constructor": "#fff" }, /unknown token/)
    refuse(JSON.parse('{"__proto__":"#fff"}'), /unknown token/)
    refuse(null, /expected an object/)
    refuse(["--ui-accent"], /expected an object/)
    for (const value of [
      "red;} body{display:none",
      "#fff} html{background:url(https://example.com/x)",
      "url(https://example.com/x)",
      "var(--ui-danger)",
      "color-mix(in srgb, red, blue)",
      "rgb(0 0 0); position: fixed",
      "rgb(1 2)",
      "#12345",
      "expression(alert(1))",
      "/* */ #fff",
      "\\23 fff",
      "",
      "x".repeat(65),
      7,
      undefined,
      {},
      { light: "#fff", system: "#000" },
      { dark: "javascript:alert(1)" },
    ]) refuse({ "--ui-accent": value }, /--ui-accent must be/)
    refuse({ "--ui-font": '"Inter"; } body { display: none' }, /--ui-font must be/)
    refuse({ "--ui-font": 'Inter, url(https://example.com/x)' }, /--ui-font must be/)
    // Bare CSS-wide keywords name no family and would break the `font` shorthand that reads the token.
    for (const value of ["inherit", "Inter, inherit", "initial, sans-serif", "unset", "revert", "REVERT-LAYER", "default", "--ui-danger", "Inter,, serif", '"Inter\\"']) refuse({ "--ui-font": value }, /--ui-font must be/)
    refuse({ "--ui-radius": "400px" }, /--ui-radius must be/)
    refuse({ "--ui-radius": "calc(1px + 1px)" }, /--ui-radius must be/)
    // One bad value refuses the whole call, including the values that were fine.
    refuse({ "--ui-accent": "#ff0066", "--ui-muted": "blink" }, /--ui-muted must be/)
    assert.equal(token("--ui-accent"), "#8794ff")
    assert.equal(document.getElementById("moyai-theme-overrides"), null)
  })
})

test("every accepted colour, font and radius form reaches the page unchanged", () => {
  withApp(({ token, document }) => {
    loadShippedTheme(document)
    for (const value of ["#f06", "#ff0066", "#ff006680", "rgb(255, 0, 102)", "rgba(255, 0, 102, .5)", "rgb(255 0 102 / 50%)", "hsl(336deg 100% 50%)", "hsl(none 0% 50%)", "oklch(62% 0.25 12)", "oklab(0.6 0.2 0.05 / .8)"]) {
      const remove = ui.theme({ "--ui-accent": ` ${value} ` })
      assert.equal(token("--ui-accent"), value)
      remove()
    }
    const remove = ui.theme({ "--ui-font": '"Inter", system-ui, sans-serif', "--ui-font-mono": "JetBrains Mono, ui-monospace, monospace", "--ui-radius": "0" })
    assert.equal(token("--ui-font"), '"Inter", system-ui, sans-serif')
    assert.equal(token("--ui-font-mono"), "JetBrains Mono, ui-monospace, monospace")
    assert.equal(token("--ui-radius"), "0")
    remove()
    // System font names, names in other scripts (with combining marks), and quoted names with an apostrophe or the word "inherit".
    for (const value of ["\u0928\u094b\u091f\u094b \u0938\u0948\u0928\u094d\u0938, sans-serif", '"\u0e2a\u0e32\u0e23\u0e1a\u0e23\u0e23\u0e13 \u0e01\u0e33\u0e01\u0e31\u0e1a", serif', '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif', "\u6e38\u30b4\u30b7\u30c3\u30af, \"Noto Sans JP\", sans-serif", `"Baskerville's Old Face", serif`, '"inherit", serif']) {
      const removeFont = ui.theme({ "--ui-font": value })
      assert.equal(token("--ui-font"), value)
      removeFont()
    }
  })
})

test("a value the browser cannot use is refused even when its shape is allowed", () => {
  withApp(({ token, document }) => {
    loadShippedTheme(document)
    const globals = globalThis as unknown as Record<string, unknown>
    const asked: string[] = []
    // Stands in for the browser, which knows `rgb(1 / 2 / 3)` is not a colour. "Broken Font" plays a font list it rejects.
    globals.CSS = { supports: (property: string, value: string) => { asked.push(property); return value !== "rgb(1 / 2 / 3)" && value !== "Broken Font" } }
    try {
      const remove = ui.theme({ "--ui-accent": "#ff0066", "--ui-font": "Inter, sans-serif" })
      assert.deepEqual(asked, ["color", "font-family"])
      assert.throws(() => ui.theme({ "--ui-muted": "#fff", "--ui-accent": "rgb(1 / 2 / 3)" }), /--ui-accent must be/)
      assert.throws(() => ui.theme({ "--ui-font": "Broken Font" }), /--ui-font must be/)
      // The refused calls left the earlier override and the other tokens as they were.
      assert.equal(token("--ui-accent"), "#ff0066")
      assert.equal(token("--ui-muted"), "#9a9eab")
      assert.equal(token("--ui-font"), "Inter, sans-serif")
      remove()
      assert.equal(token("--ui-accent"), "#8794ff")
    } finally { delete globals.CSS }
  })
})

test("the supported token list and its docs match theme.css", () => {
  const declared = (source: string) => new Set([...source.matchAll(/^\s*(--ui-[a-z-]+):/gm)].map((match) => match[1]))
  const shippedTokens = declared(block(":root"))
  // Sizes that phone and touch media queries in theme.css restate, and a compound shadow: not themeable.
  const fixed = ["--ui-shadow", "--ui-gutter", "--ui-page-width", "--ui-reading-width", "--ui-topbar-height", "--ui-details-width", "--ui-control-height"]
  // The scales every component sizes itself from. A theme changes colour and font, not the steps.
  const scale = (token: string) => /^--ui-(?:text|weight|leading|space|duration|z)-|^--ui-radius-|^--ui-(?:control-(?:sm|md)|row-height|duration|ease-out)$/.test(token)
  // A token added to theme.css must be made themeable or listed as fixed here.
  assert.deepEqual([...shippedTokens].filter(token => !scale(token)).sort(), [...Object.keys(themeTokens), ...fixed].sort())
  for (const token of declared(block('html[data-theme="light"]'))) assert.ok(shippedTokens.has(token), `${token} has a dark value`)
  const docs = readFileSync(new URL("../../../docs/theme-tokens.md", import.meta.url), "utf8")
  const documented = [...docs.matchAll(/^\| `(--ui-[a-z-]+)` \|/gm)].map((match) => match[1])
  assert.deepEqual(documented.sort(), Object.keys(themeTokens).sort())
  for (const token of fixed) assert.ok(docs.includes(`\`${token}\``), `${token} is documented as fixed`)
  assert.ok(docs.includes("packages/web/ui/DESIGN.md#scales"), "the scale tokens are documented as fixed")
})

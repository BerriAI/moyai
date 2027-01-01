// Runtime overrides for the design tokens in ../theme.css. This is `ui.theme()` in the plugin API.
// Callers may be third-party plugins, so only the tokens listed here are accepted and every value is
// checked before it reaches a stylesheet. See docs/theme-tokens.md.

type Kind = "color" | "font" | "radius"

export const themeTokens = {
  "--ui-canvas": "color",
  "--ui-background": "color",
  "--ui-subtle": "color",
  "--ui-secondary": "color",
  "--ui-hover": "color",
  "--ui-selection": "color",
  "--ui-foreground": "color",
  "--ui-muted": "color",
  "--ui-border": "color",
  "--ui-accent": "color",
  "--ui-brand": "color",
  "--ui-success": "color",
  "--ui-warning": "color",
  "--ui-danger": "color",
  "--ui-destructive": "color",
  "--ui-overlay": "color",
  "--ui-primary": "color",
  "--ui-primary-foreground": "color",
  "--ui-font": "font",
  "--ui-font-mono": "font",
  "--ui-radius": "radius",
} as const satisfies Record<`--ui-${string}`, Kind>

export type ThemeToken = keyof typeof themeTokens
/** A string applies in both appearances. An object sets light and dark separately. */
export type ThemeValue = string | { light?: string; dark?: string }
export type ThemeOverrides = Partial<Record<ThemeToken, ThemeValue>>

const number = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)`
const channel = `(?:none|${number}(?:%|deg|grad|rad|turn)?)`
const hexColor = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
// No nested functions, so var(), url() and color-mix() never get through.
const functionColor = new RegExp(String.raw`^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(\s*${channel}(?:\s*[,/\s]\s*${channel}){2,3}\s*\)$`, "i")
// A family is a double-quoted name or one made of bare words, in any script.
const word = String.raw`-?[\p{L}_][\p{L}\p{M}\p{N}_-]*`
const family = String.raw`(?:"[\p{L}\p{M}\p{N} ._'-]+"|${word}(?: ${word})*)`
const fontList = new RegExp(String.raw`^${family}(?:\s*,\s*${family})*$`, "u")
// Bare, these reset the property instead of naming a family, which breaks the `font` shorthand that reads the token.
const cssWide = new Set(["inherit", "initial", "unset", "revert", "revert-layer", "default"])
const radius = /^(?:0|\d{1,2}(?:\.\d+)?px)$/
// The patterns keep a value inside its declaration. The browser then confirms it can use the value.
const supported = (property: string, value: string) => typeof CSS === "undefined" || CSS.supports(property, value)

const valid: Record<Kind, (value: string) => boolean> = {
  color: (value) => value.length <= 64 && (hexColor.test(value) || functionColor.test(value)) && supported("color", value),
  font: (value) => value.length <= 200 && fontList.test(value) && !value.split(",").some((name) => cssWide.has(name.trim().toLowerCase())) && supported("font-family", value),
  radius: (value) => radius.test(value) && parseFloat(value) <= 24,
}
const expected: Record<Kind, string> = {
  color: "a hex colour or an rgb(), hsl(), hwb(), lab(), lch(), oklab() or oklch() colour",
  font: "a comma-separated list of font family names",
  radius: "0 or a length from 0px to 24px",
}

type Appearance = "light" | "dark"
type Layer = Record<Appearance, Record<string, string>>

function check(token: ThemeToken, value: unknown) {
  const kind = themeTokens[token]
  const trimmed = typeof value === "string" ? value.trim() : ""
  if (!valid[kind](trimmed)) throw new TypeError(`ui.theme: ${token} must be ${expected[kind]}`)
  return trimmed
}

function parse(overrides: ThemeOverrides): Layer {
  if (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)) throw new TypeError("ui.theme: expected an object of tokens")
  const layer: Layer = { light: {}, dark: {} }
  for (const [name, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(themeTokens, name)) throw new TypeError(`ui.theme: unknown token ${JSON.stringify(name)}`)
    const token = name as ThemeToken
    if (typeof value === "string") {
      layer.light[token] = layer.dark[token] = check(token, value)
      continue
    }
    const entries = typeof value === "object" && value !== null ? Object.entries(value) : []
    if (!entries.length || entries.some(([appearance]) => appearance !== "light" && appearance !== "dark")) {
      throw new TypeError(`ui.theme: ${token} must be a string or an object with light and dark values`)
    }
    for (const [appearance, item] of entries) layer[appearance as Appearance][token] = check(token, item)
  }
  return layer
}

const styleId = "moyai-theme-overrides"
// Both selectors outrank `:root` and `html[data-theme="light"]` in theme.css wherever this sheet sits in the document.
const selectors: Record<Appearance, string> = {
  dark: 'html:root:not([data-theme="light"])',
  light: 'html:root[data-theme="light"]',
}
const layers: Layer[] = []

function render() {
  const rules = (["dark", "light"] as const).flatMap((appearance) => {
    const merged: Record<string, string> = Object.assign({}, ...layers.map((layer) => layer[appearance]))
    const declarations = Object.entries(merged).map(([token, value]) => `${token}:${value}`)
    return declarations.length ? [`${selectors[appearance]}{${declarations.join(";")}}`] : []
  })
  let style = document.getElementById(styleId)
  if (!rules.length) {
    style?.remove()
  } else {
    if (!style) {
      style = document.createElement("style")
      style.id = styleId
      document.head.append(style)
    }
    style.textContent = rules.join("\n")
  }
  // The browser chrome colour follows the canvas; appearance.ts sets it the same way on a light or dark switch.
  const canvas = getComputedStyle(document.documentElement).getPropertyValue("--ui-canvas").trim()
  if (canvas) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", canvas)
}

/**
 * Override design tokens at runtime. Later calls win over earlier ones, token by token.
 * Throws a TypeError, and changes nothing, when a token is unknown or a value is not allowed.
 * Returns a function that removes this call's overrides.
 */
export function theme(overrides: ThemeOverrides): () => void {
  const layer = parse(overrides)
  layers.push(layer)
  render()
  return () => {
    const index = layers.indexOf(layer)
    if (index < 0) return
    layers.splice(index, 1)
    render()
  }
}

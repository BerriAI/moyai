import assert from "node:assert/strict"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

// Holds the web app to the scales in ui/theme.css and ui/DESIGN.md#scales. A size, weight, radius, gap, colour or
// duration that is not a step of a scale is counted per file. Each file may hold at most the count recorded in
// design-scale-baseline.json, so existing drift can only shrink and new code starts on the scale.
// After removing drift, lower the record with: UPDATE_DESIGN_BASELINE=1 npm run test -w @moyai/web

const web = fileURLToPath(new URL("..", import.meta.url))
const baselinePath = join(web, "test/design-scale-baseline.json")

const px = (steps: number[]) => (value: number, unit: string) => unit === "px" && steps.includes(value)
const SPACE = [0, 1, 2, 4, 6, 8, 12, 16, 20, 24, 32, 48]

type Rule = { name: string; property: RegExp; allowed: (value: number, unit: string) => boolean; units: RegExp; use: string }
const rules: Rule[] = [
  { name: "font-size", property: /^font-size$/, units: /^px$/, allowed: px([11, 12, 13, 14, 16, 20, 28]),
    use: "--ui-text-2xs|xs|sm|md|lg|xl|2xl (11, 12, 13, 14, 16, 20, 28px)" },
  { name: "font-weight", property: /^font-weight$/, units: /^$/, allowed: (value) => [400, 500, 600].includes(value),
    use: "--ui-weight-regular|medium|semibold (400, 500, 600)" },
  { name: "radius", property: /^border(?:-[a-z]+)*-radius$/, units: /^px$/, allowed: px([0, 4, 6, 8, 12, 16, 999]),
    use: "--ui-radius-xs|sm (4, 6px), --ui-radius (8px), --ui-radius-lg|xl|full (12, 16, 999px)" },
  { name: "space", property: /^(?:gap|row-gap|column-gap|padding(?:-[a-z]+)*|margin(?:-[a-z]+)*)$/, units: /^px$/,
    allowed: (value, unit) => px(SPACE)(Math.abs(value), unit), use: "--ui-space-1 to --ui-space-10 (2, 4, 6, 8, 12, 16, 20, 24, 32, 48px)" },
  { name: "duration", property: /^(?:transition|animation)(?:-duration)?$/, units: /^m?s$/,
    allowed: (value, unit) => [0, 120, 160, 200].includes(unit === "s" ? Math.round(value * 1000) : value),
    use: "--ui-duration-fast, --ui-duration, --ui-duration-slow (120, 160, 200ms)" },
]
const colourUse = "a --ui-* colour token, or color-mix() of tokens"
const size = rules[0], weight = rules[1]
// A colour by name is as fixed as one by number. Only read where a colour can be, so `white-space` is not one.
const paints = /color|background|border|outline|fill|stroke|shadow|filter|^caret|^accent|decoration/
const named = /(?<![\w-])(?:white|black|red|green|blue|yellow|orange|purple|pink|gr[ae]y|silver|navy|teal|cyan|magenta|brown|gold|maroon|olive|lime|aqua|fuchsia|indigo|violet|crimson|coral|salmon|tomato|beige|ivory|khaki|lavender|plum|tan|orchid|turquoise|[a-z]+(?:gr[ae]y|blue|green|red|white))(?![\w-])/i

/** Drops var(), calc(), clamp(), min(), max() and env() with everything inside them: what they hold is a token or a deliberate formula. */
function withoutFunctions(value: string): string {
  let out = "", depth = 0
  for (let index = 0; index < value.length; index++) {
    if (depth === 0) {
      const call = /^(?:var|calc|clamp|min|max|env)\(/.exec(value.slice(index))
      if (call) { depth = 1; index += call[0].length - 1; continue }
      out += value[index]
    } else if (value[index] === "(") depth++
    else if (value[index] === ")") depth--
  }
  return out
}

export type Finding = { file: string; line: number; rule: string; text: string; use: string }

export function findingsIn(file: string, source: string): Finding[] {
  const findings: Finding[] = []
  const css = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
  for (const match of css.matchAll(/(?<![\w-])(--)?([a-z-]+)\s*:\s*([^;{}]+)/g)) {
    const [, custom, property, raw] = match
    if (custom) continue
    // A font face describes the file: its weight is the range the file covers, not a weight anything is set in.
    if (/@font-face\s*$/.test(css.slice(0, css.lastIndexOf("{", match.index)))) continue
    const line = css.slice(0, match.index).split("\n").length
    const value = withoutFunctions(raw)
    const text = `${property}: ${raw.trim()}`
    if (property === "font") {
      // The shorthand: an optional weight, then the size, then "/" and a line height.
      // What follows the slash is a line height, which has no scale of its own here. A bare three-digit number is the weight.
      const parts = value.replace(/\/\s*[\d.]+[a-z%]*/g, " ")
      const heavy = /(?<![\w.-])([1-9]\d\d)(?![\w.%-])/.exec(parts)
      const tall = /(?<![\w.-])(\d*\.?\d+)px/.exec(parts)
      if ((heavy && !weight.allowed(Number(heavy[1]), "")) || /(?<![\w-])(?:bold|bolder|lighter)(?![\w-])/.test(parts)) findings.push({ file, line, rule: weight.name, text, use: weight.use })
      if (tall && !size.allowed(Number(tall[1]), "px")) findings.push({ file, line, rule: size.name, text, use: size.use })
    }
    for (const rule of rules) {
      if (!rule.property.test(property)) continue
      if (rule.name === "duration") {
        // A looping effect such as a spinner runs for as long as it suits the motion. The scale is for things that arrive and leave.
        // Each transition or animation in a list is judged alone, and only its first time: the second is a delay.
        // A bare animation-duration is judged by its own rule block, which is as far as this reads.
        const block = css.slice(css.lastIndexOf("{", match.index) + 1, css.indexOf("}", match.index))
        if (property === "animation-duration" && /\binfinite\b/.test(block)) continue
        for (const one of raw.split(/,(?![^(]*\))/)) {
          if (property.startsWith("animation") && /\binfinite\b/.test(one)) continue
          const time = /(?<![\w.#-])(-?\d*\.?\d+)(m?s)(?![\w-])/.exec(withoutFunctions(one))
          if (time && !rule.allowed(Number(time[1]), time[2])) findings.push({ file, line, rule: rule.name, text, use: rule.use })
        }
        continue
      }
      for (const number of value.matchAll(/(?<![\w.#-])(-?\d*\.?\d+)([a-z%]*)/g)) {
        const unit = number[2]
        if (!rule.units.test(unit)) continue
        if (!rule.allowed(Number(number[1]), unit)) findings.push({ file, line, rule: rule.name, text, use: rule.use })
      }
    }
    // One finding for each fixed colour, so a shadow or gradient that already has one cannot quietly gain another.
    const bare = raw.replace(/url\([^)]*\)|"[^"]*"|'[^']*'/g, "")
    let colours = [...bare.matchAll(/#[0-9a-f]{3,8}\b|(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklch|oklab|color)\(/gi)].length
    if (paints.test(property)) colours += [...bare.matchAll(new RegExp(named.source, "gi"))].length
    for (let count = 0; count < colours; count++) findings.push({ file, line, rule: "colour", text, use: colourUse })
    // `bold` is 700 and the relative words depend on the parent: neither is a step.
    if (property === "font-weight" && /(?<![\w-])(?:bold|bolder|lighter)(?![\w-])/.test(value)) findings.push({ file, line, rule: weight.name, text, use: weight.use })
  }
  return findings
}

function stylesheets(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return ["node_modules", "dist", "assets", "public"].includes(entry.name) ? [] : stylesheets(path)
    return entry.name.endsWith(".css") ? [path] : []
  })
}

type Counts = Record<string, Record<string, number>>

function scan(): { counts: Counts; findings: Finding[] } {
  const counts: Counts = {}
  const findings: Finding[] = []
  // theme.css is where the raw values live. Every other stylesheet reads them from there.
  for (const path of [...stylesheets(join(web, "src")), ...stylesheets(join(web, "ui"))].sort()) {
    const file = relative(web, path)
    if (file === "ui/theme.css") continue
    for (const finding of findingsIn(file, readFileSync(path, "utf8"))) {
      findings.push(finding)
      const entry = counts[file] ??= {}
      entry[finding.rule] = (entry[finding.rule] ?? 0) + 1
    }
  }
  return { counts, findings }
}

test("the scale check reads a stylesheet the way it is written", () => {
  const found = (source: string) => findingsIn("x.css", source).map((finding) => finding.rule)
  assert.deepEqual(found(".a { font-size: 13px; font-weight: 500; border-radius: 8px; gap: 12px; padding: 4px 16px; }"), [])
  assert.deepEqual(found(".a { font-size: var(--ui-text-sm); padding: calc(var(--ui-space-4) + 3px); color: var(--ui-muted); }"), [])
  assert.deepEqual(found(".a { font-size: 12.5px; }"), ["font-size"])
  assert.deepEqual(found(".a { font-weight: 550; }"), ["font-weight"])
  assert.deepEqual(found(".a { border-radius: 8px 8px 5px 8px; }"), ["radius"])
  assert.deepEqual(found(".a { padding: 10px 14px; margin-top: -3px; }"), ["space", "space", "space"])
  assert.deepEqual(found(".a { transition: color 140ms, opacity .2s; }"), ["duration"])
  assert.deepEqual(found(".a { color: #8794ff; background: rgb(0 0 0 / .5); }"), ["colour", "colour"])
  assert.deepEqual(found(".a { background: color-mix(in srgb, var(--ui-accent) 14%, transparent); --local: 13px; }"), [])
  assert.deepEqual(found("/* font-size: 15px */ .a { line-height: 20px; width: 37px; }"), [])
  assert.deepEqual(found(".a { font: 500 14px/1.5 var(--ui-font); }"), [])
  assert.deepEqual(found(".a { font: 640 15px/1.5 var(--ui-font); }"), ["font-weight", "font-size"])
  assert.deepEqual(found(".a { font: 12.5px var(--ui-font-mono); }"), ["font-size"])
  assert.deepEqual(found(".a { font: 500 var(--ui-text-md)/21px var(--ui-font); } .b { font: var(--ui-text-md)/21px var(--ui-font); }"), [])
  assert.deepEqual(found(".a { font: 550 var(--ui-text-md)/1.5 var(--ui-font); } .b { font: italic 15px/20px serif; }"), ["font-weight", "font-size"])
  assert.deepEqual(found(".a { animation: appear 140ms ease-out; }"), ["duration"])
  assert.deepEqual(found(".a { animation: appear 160ms var(--ui-ease-out); animation: spin 1s linear infinite; }"), [])
  assert.deepEqual(found(".a { animation: spin 1s linear infinite, appear 140ms ease-out; }"), ["duration"])
  assert.deepEqual(found(".a { animation: spin 1s linear infinite; animation-duration: 1.4s; } .b { animation-duration: 140ms; }"), ["duration"])
  assert.deepEqual(found(".a { transition: opacity 120ms 40ms, color 140ms; animation: appear 160ms 75ms; }"), ["duration"])
  assert.deepEqual(found("@font-face { font-family: X; font-weight: 100 900; } .a { font-weight: 450; }"), ["font-weight"])
  assert.deepEqual(found(".a { background: white; border: 1px solid lightgray; color: lch(50% 40 20); }"), ["colour", "colour", "colour"])
  assert.deepEqual(found(".a { box-shadow: 0 1px 2px #0003, 0 0 0 1px rgb(0 0 0 / .2); }"), ["colour", "colour"])
  assert.deepEqual(found(".a { font-weight: bold; } .b { font-weight: normal; }"), ["font-weight"])
  assert.deepEqual(found(".a { font: bold var(--ui-text-md)/1.5 var(--ui-font); }"), ["font-weight"])
  assert.deepEqual(found(".a { color: var(--x, white); filter: drop-shadow(0 1px 2px black); } .b { color: var(--ui-white, var(--ui-foreground)); }"), ["colour", "colour"])
  assert.deepEqual(found(".a { white-space: nowrap; color: transparent; fill: currentColor; background: color-mix(in srgb, var(--ui-accent) 8%, transparent); }"), [])
})

test("no stylesheet drifts further from the design scales", (t) => {
  const { counts, findings } = scan()
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as Counts
  if (process.env.UPDATE_DESIGN_BASELINE) {
    // The record only ever goes down. A file that is not in it yet starts at zero.
    const next: Counts = {}
    for (const [file, rulesFound] of Object.entries(counts)) {
      for (const [rule, count] of Object.entries(rulesFound)) {
        const allowed = Math.min(count, baseline[file]?.[rule] ?? 0)
        if (allowed > 0) (next[file] ??= {})[rule] = allowed
      }
    }
    writeFileSync(baselinePath, JSON.stringify(next, null, 2) + "\n")
  }
  const record = JSON.parse(readFileSync(baselinePath, "utf8")) as Counts
  const problems: string[] = []
  for (const file of new Set([...Object.keys(counts), ...Object.keys(record)])) {
    for (const rule of new Set([...Object.keys(counts[file] ?? {}), ...Object.keys(record[file] ?? {})])) {
      const now = counts[file]?.[rule] ?? 0
      const allowed = record[file]?.[rule] ?? 0
      if (now > allowed) {
        const lines = findings.filter((finding) => finding.file === file && finding.rule === rule)
        problems.push(
          `${file}: ${now} off-scale ${rule} values, ${now - allowed} more than its record of ${allowed}. Use ${lines[0].use}.\n` +
          lines.map((finding) => `    ${file}:${finding.line}  ${finding.text}`).join("\n"),
        )
      } else if (now < allowed) {
        // Not a failure: another change landing first can lower a count, and that must not turn the build red.
        t.diagnostic(`${file}: ${now} off-scale ${rule} values, down from ${allowed}. Lock that in: UPDATE_DESIGN_BASELINE=1 npm run test -w @moyai/web`)
      }
    }
  }
  assert.equal(problems.length, 0, `\n${problems.join("\n")}\n\nThe scales are in packages/web/ui/DESIGN.md#scales. Do not raise a record in design-scale-baseline.json.`)
})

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
  { name: "duration", property: /^transition(?:-duration)?$/, units: /^m?s$/,
    allowed: (value, unit) => [0, 120, 160, 200].includes(unit === "s" ? Math.round(value * 1000) : value),
    use: "--ui-duration-fast, --ui-duration, --ui-duration-slow (120, 160, 200ms)" },
]
const colourUse = "a --ui-* colour token, or color-mix() of tokens"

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
    const line = css.slice(0, match.index).split("\n").length
    const value = withoutFunctions(raw)
    const text = `${property}: ${raw.trim()}`
    for (const rule of rules) {
      if (!rule.property.test(property)) continue
      for (const number of value.matchAll(/(?<![\w.#-])(-?\d*\.?\d+)([a-z%]*)/g)) {
        const unit = number[2]
        if (!rule.units.test(unit)) continue
        if (!rule.allowed(Number(number[1]), unit)) findings.push({ file, line, rule: rule.name, text, use: rule.use })
      }
    }
    if (/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab)\(/i.test(raw.replace(/url\([^)]*\)/g, ""))) {
      findings.push({ file, line, rule: "colour", text, use: colourUse })
    }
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
})

test("no stylesheet drifts further from the design scales", () => {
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
        problems.push(`${file}: ${now} off-scale ${rule} values, down from ${allowed}. Lock that in: UPDATE_DESIGN_BASELINE=1 npm run test -w @moyai/web`)
      }
    }
  }
  assert.equal(problems.length, 0, `\n${problems.join("\n")}\n\nThe scales are in packages/web/ui/DESIGN.md#scales. Do not raise a record in design-scale-baseline.json.`)
})

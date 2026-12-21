import assert from "node:assert/strict"
import test from "node:test"
import { ListLayoutPass, MarkdownTable, SlackMrkdwnRenderer, TablePass } from "./mrkdwn.js"

const render = (markdown: string) => SlackMrkdwnRenderer.default.render(markdown)

test("a GFM table becomes an aligned code block with plain cells", () => {
  assert.equal(render([
    "Results:",
    "| Check | Result |",
    "| --- | :-: |",
    "| `typecheck` | **pass** |",
    "| [CI](https://ci.example/1) | 3 failed |",
    "Done.",
  ].join("\n")), [
    "Results:",
    "",
    "```",
    "Check                      Result",
    "─────────────────────────  ────────",
    "typecheck                  pass",
    "CI (https://ci.example/1)  3 failed",
    "```",
    "",
    "Done.",
  ].join("\n"))
})

test("tables inside fenced code stay literal", () => {
  const code = "```\n| a | b |\n|---|---|\n| 1 | 2 |\n```"
  assert.equal(new TablePass().apply(code), code)
})

test("pipes that are not a table are left alone", () => {
  assert.equal(MarkdownTable.parse(["a | b", "plain text"], 0), undefined)
  assert.equal(render("Use `a | b` to pipe."), "Use `a | b` to pipe.")
})

test("lists use one space after the marker and nest under the parent's text", () => {
  assert.equal(render("1. a\n   - b\n     - c\n2. d\n\n   more about d\n\nAfter."), [
    "1. a",
    "   • b",
    "     • c",
    "2. d",
    "",
    "   more about d",
    "",
    "After.",
  ].join("\n"))
})

test("loose lists lose their blank lines", () => {
  assert.equal(render("- a\n\n- b\n\nText"), "• a\n• b\n\nText")
})

test("adjacent bullet and numbered lists stay separate", () => {
  assert.equal(render("- a\n- b\n\n1. c\n2. d"), "• a\n• b\n\n1. c\n2. d")
})

test("task boxes keep their state", () => {
  assert.equal(render("- [ ] todo\n- [x] done"), "• ☐ todo\n• ☑ done")
})

test("a thematic break renders as a line", () => {
  assert.equal(render("a\n\n---\n\nb"), "a\n\n──────────\n\nb")
})

test("list passes never touch fenced code", () => {
  const code = "```\n•   keep\n    indented\n```"
  assert.equal(new ListLayoutPass().apply(code), code)
})

test("a converter failure falls back to the original text", () => {
  const renderer = new SlackMrkdwnRenderer([], [], () => { throw new Error("bad link") })
  assert.equal(renderer.render("[x](https://e.com/%zz)"), "[x](https://e.com/%zz)")
})

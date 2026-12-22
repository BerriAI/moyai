import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import { hasStaticMarkup } from "../src/components/artifactPreview"

const { JSDOM } = createRequire(import.meta.url)("jsdom")
const { document } = new JSDOM("").window

test("script-built covers fall back to the title when only layout or hidden markup is present", () => {
  for (const shell of [
    '<div style="height: 100%"></div>',
    '<input type="hidden" value="state">',
    '<div hidden><h1>Waiting</h1></div>',
    '<div style="display: none"><input></div>',
    '<span style="visibility:hidden">Loading</span>',
    '<div style="opacity:0"><svg><rect /></svg></div>',
    '<svg></svg><table></table>',
  ]) {
    assert.equal(hasStaticMarkup(document, `<title>Chart</title>${shell}<script>draw()</script>`), false, shell)
  }
})

test("visible static content still gets an HTML preview", () => {
  for (const html of [
    '<input type="hidden"><h1>Report</h1>',
    '<div style="color:blue">Summary</div>',
    '<svg><circle r="8" /></svg>',
    '<input type="text">',
    '<img src="data:,preview" />',
  ]) {
    assert.equal(hasStaticMarkup(document, html), true, html)
  }
})

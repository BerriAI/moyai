import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { SessionActivity } from "../src/components/SessionActivity"

test("labels notes-only activity as Progress", () => {
  const html = renderToStaticMarkup(createElement(SessionActivity, {
    tools: [], omitted: 0, notes: ["Checking the workspace."], running: false,
  }))
  assert.match(html, /<summary><span>Progress<\/span>/)
  assert.match(html, /<p>Checking the workspace\.<\/p>/)
})

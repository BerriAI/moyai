import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { readableTitle, shortLink } from "./session-title.js"

describe("readableTitle", () => {
  it("turns links into issue, PR and repo references", () => {
    assert.equal(shortLink("https://linear.app/litellm-ai/issue/LIT-12169/unify-provider-auth"), "LIT-12169 unify provider auth")
    assert.equal(shortLink("https://github.com/BerriAI/moyai/pull/1508/files"), "BerriAI/moyai#1508")
    assert.equal(shortLink("https://github.com/BerriAI/moyai"), "BerriAI/moyai")
    assert.equal(shortLink("https://example.slack.com/archives/C1/p1"), "Slack message")
    assert.equal(shortLink("https://docs.example.com/a/b?c=d"), "docs.example.com")
  })

  it("cleans the titles seen in the sidebar", () => {
    assert.equal(readableTitle("https://linear.app/litellm-ai/issue/LIT-12169/unify-provider-auth"), "LIT-12169 unify provider auth")
    assert.equal(readableTitle("can we do this too pls https://linear.app/litellm-ai/issue/LIT-9/fix-sso"), "can we do this too pls LIT-9 fix sso")
    assert.equal(readableTitle(":thread: Telemetry on Moyai - i need telemetry"), "Telemetry on Moyai - i need telemetry")
    assert.equal(readableTitle("pls start scoping 1 &amp; 2, do we support it?"), "pls start scoping 1 & 2, do we support it?")
    assert.equal(readableTitle("<@U123> look at <https://github.com/BerriAI/moyai/pull/7|this PR> in <#C1|eng>"), "look at this PR in #eng")
    assert.equal(readableTitle("<https://moyai.internal.litellm.ai/sessions/sess"), "moyai.internal.litellm.ai")
    assert.equal(readableTitle("&lt;https://github.com/BerriAI/moyai/issues/3&gt; *please* fix `this`"), "BerriAI/moyai#3 please fix this")
    assert.equal(readableTitle("meet at 10:30 tomorrow"), "meet at 10:30 tomorrow")
    assert.equal(readableTitle("<#C123> delete *.log files, 2 * 3 is *six*"), "delete *.log files, 2 * 3 is six")
    assert.equal(readableTitle("**Fix login** and ***now*** (*please*) \"*ok*\""), "Fix login and now (please) \"ok\"")
    assert.equal(readableTitle("list *.* files and *.py* too"), "list *.* files and *.py* too")
    assert.equal(readableTitle("**`npm ci`** in *<#C1|eng>* for src/*test*/x"), "npm ci in #eng for src/*test*/x")
    assert.equal(readableTitle("see [PR](https://github.com/BerriAI/moyai/pull/12). Also https://github.com/BerriAI/moyai/issues/3, ok"),
      "see [PR](BerriAI/moyai#12). Also BerriAI/moyai#3, ok")
  })

  it("stays fast on long adversarial input", () => {
    const started = performance.now()
    readableTitle(`https://github.com/o/r/${")".repeat(200_000)}x ${"<a|".repeat(50_000)}`)
    assert.ok(performance.now() - started < 200)
  })

  it("cuts long text at a word boundary", () => {
    const title = readableTitle("AI is a problem. When I use it and it generates images or videos the session gets slow and stuck")
    assert.equal(title, "AI is a problem. When I use it and it generates images or…")
    assert.ok(Array.from(title).length <= 64)
    assert.equal(readableTitle("x".repeat(70), 10), `${"x".repeat(9)}…`)
    assert.equal(Array.from(readableTitle("😀".repeat(70), 10)).length, 10)
    // Emoji count as one character when finding the last space.
    assert.equal(readableTitle(`ab ${"😀".repeat(4)} ${"x".repeat(20)}`, 12), `ab ${"😀".repeat(4)}…`)
  })
})

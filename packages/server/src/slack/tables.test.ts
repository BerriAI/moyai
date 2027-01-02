import assert from "node:assert/strict"
import test from "node:test"
import { WebAPIPlatformError, WebClient, type KnownBlock } from "@slack/web-api"
import { postWithTables, slackTableBlocks } from "./tables.js"
import { deliverSlackReply, formatSlackPart, formatSlackReply } from "./workspace.js"

const format = formatSlackPart
const cell = (...elements: unknown[]) => ({ type: "rich_text", elements: [{ type: "rich_text_section", elements }] })
const text = (text: string, style?: Record<string, true>) => ({ type: "text", text, ...(style && { style }) })
const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text } })
const target = { channel: "C1", threadTs: "1700.100", senderId: "U1" }
const payloads = (calls: { mock: { calls: { arguments: unknown[] }[] } }) =>
  calls.mock.calls.map(call => call.arguments[1] as { text: string; blocks?: KnownBlock[] })

test("a Markdown table becomes a wrapped native table between the text around it", () => {
  const markdown = [
    "**Triage** for today:", "",
    "| Issue | Owner | Count |", "|:--|:-:|--:|", "| Login fails | Ana | 3 |", "| Slow search |  | 12 |", "",
    "See [the board](https://example.com/board).",
  ].join("\n")
  assert.deepEqual(slackTableBlocks(markdown, format), [
    section("​*Triage*​ for today:"),
    {
      type: "table",
      column_settings: [
        { is_wrapped: true, align: "left" }, { is_wrapped: true, align: "center" }, { is_wrapped: true, align: "right" },
      ],
      rows: [
        [cell(text("Issue")), cell(text("Owner")), cell(text("Count"))],
        [cell(text("Login fails")), cell(text("Ana")), cell(text("3"))],
        [cell(text("Slow search")), { type: "raw_text", text: " " }, cell(text("12"))],
      ],
    },
    section("See <https://example.com/board|the board>."),
  ])
})

test("links, bold, italic, strikethrough and inline code keep their formatting inside cells", () => {
  const [table] = slackTableBlocks([
    "| Item | Notes |", "|---|---|",
    "| [PR 12](https://example.com/pull/12) | **urgent** and *soon*, ~~old~~ `npm test` |",
    "| [**bold link**](https://example.com/a) | [relative](/docs) a \\| b |",
    "| <@U2ABC> owns it | <!here> |",
    "| <@W3DEF\\|ana> in <#C4GHI\\|release> | <#C5JKL> |",
  ].join("\n"), format)!
  assert.deepEqual((table as { rows: unknown[][] }).rows.slice(1), [
    [
      cell({ type: "link", url: "https://example.com/pull/12", text: "PR 12" }),
      cell(text("urgent", { bold: true }), text(" and "), text("soon", { italic: true }), text(", "),
        text("old", { strike: true }), text(" "), text("npm test", { code: true })),
    ],
    [
      cell({ type: "link", url: "https://example.com/a", text: "bold link" }),
      // Slack refuses a link it cannot open, so a relative one stays as its label.
      cell(text("relative"), text(" a | b")),
    ],
    // A mention still notifies its user; a broadcast in a cell is shown, never sent.
    [cell({ type: "user", user_id: "U2ABC" }, text(" owns it")), cell(text("<!here>"))],
    [
      cell({ type: "user", user_id: "W3DEF" }, text(" in "), { type: "channel", channel_id: "C4GHI" }),
      cell({ type: "channel", channel_id: "C5JKL" }),
    ],
  ])
})

test("text without a table, and pipes in code, are left to the plain formatter", () => {
  for (const markdown of [
    "Plain **reply** with a | pipe.",
    "Run `a | b` then `c | d`.",
    "```\n| a | b |\n|---|---|\n| 1 | 2 |\n```",
    "- item\n  | a | b |\n  |---|---|\n  | 1 | 2 |",
    "| not | a table |",
    // A reference link needs its definition, which may sit on the other side of the table.
    "See [the PR][p].\n\n| a | b |\n|---|---|\n| [x][p] | 2 |\n\n[p]: https://example.com/pull/1",
  ]) assert.equal(slackTableBlocks(markdown, format), undefined, markdown)
})

test("text the formatter empties around a table is not posted raw", () => {
  const blocks = slackTableBlocks("<!-- note -->\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nAfter", format)!
  assert.deepEqual(blocks.map(block => block.type), ["table", "section"])
  assert.deepEqual(blocks[1], section("After"))
})

test("a table Slack would reject is left as text", () => {
  const table = (columns: number, rows: number, value = "x") => [
    `|${" h |".repeat(columns)}`, `|${"---|".repeat(columns)}`,
    ...Array.from({ length: rows }, () => `|${` ${value} |`.repeat(columns)}`),
  ].join("\n")
  assert.equal(slackTableBlocks(table(2, 99), format)?.length, 1)
  assert.equal(slackTableBlocks(table(2, 100), format), undefined)
  assert.equal(slackTableBlocks(table(20, 1), format)?.length, 1)
  assert.equal(slackTableBlocks(table(21, 1), format), undefined)
  // The character limit is shared by every table in the message.
  const half = table(1, 1, "x".repeat(4990))
  assert.equal(slackTableBlocks(half, format)?.length, 1)
  assert.equal(slackTableBlocks(`${half}\n\n${half}`, format)?.length, 2)
  assert.equal(slackTableBlocks(`${half}\n\n${half}\n\n${table(1, 1, "x".repeat(20))}`, format), undefined)
  assert.equal(slackTableBlocks(`${"word ".repeat(700)}\n\n${table(2, 1)}`, format), undefined)
  assert.equal(slackTableBlocks(Array.from({ length: 25 }, (_, index) => `Part ${index}\n\n${table(1, 1)}`).join("\n\n"), format), undefined)
})

test("a reply with a table posts blocks with the usual text as fallback, and other replies are unchanged", async t => {
  const calls = t.mock.method(WebClient.prototype, "apiCall", async () => ({ ok: true }))
  const link = "<https://example.com/sessions/sess-1|[↗︎]>"
  const markdown = "Before\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nAfter"
  await deliverSlackReply("bot-oauth-token", target, markdown, link)
  await deliverSlackReply("bot-oauth-token", target, "No table, just a | pipe.", link)
  await deliverSlackReply("bot-oauth-token", target, markdown, link, [{ type: "divider" }])
  const [tabled, plain, native] = payloads(calls)
  assert.equal(tabled.text, formatSlackReply(markdown, link))
  assert.deepEqual(tabled.blocks!.map(block => block.type), ["section", "table", "section", "section"])
  assert.deepEqual([tabled.blocks![0], tabled.blocks![2], tabled.blocks![3]], [section("Before"), section("After"), section(link)])
  assert.deepEqual(plain, {
    channel: "C1", thread_ts: "1700.100", text: `No table, just a | pipe. ${link}`, unfurl_links: false, unfurl_media: false,
  })
  assert.deepEqual(native.blocks, [{ type: "divider" }])
})

test("the delivery log records the blocks a table reply was posted with", async t => {
  let refuse = false
  t.mock.method(WebClient.prototype, "apiCall", async (_method: string, payload: { blocks?: unknown }) => {
    if (payload.blocks && refuse) throw new WebAPIPlatformError({ ok: false, error: "invalid_blocks" })
    return { ok: true, ts: "1700.101" }
  })
  const log = t.mock.method(console, "info", (_line: string) => {})
  const markdown = "| A | B |\n|---|---|\n| 1 | 2 |"
  await deliverSlackReply("bot-oauth-token", target, markdown)
  refuse = true
  await deliverSlackReply("bot-oauth-token", target, markdown)
  await deliverSlackReply("bot-oauth-token", target, "No table.")
  assert.deepEqual(log.mock.calls.map(call => JSON.parse(call.arguments[0])["slack.post.has_blocks"]), [true, false, false])
})

test("a table Slack refuses is posted again as text, and other failures are not retried", async t => {
  let failure = new WebAPIPlatformError({ ok: false, error: "invalid_blocks" })
  const calls = t.mock.method(WebClient.prototype, "apiCall", async (_method: string, payload: { blocks?: unknown }) => {
    if (payload.blocks) throw failure
    return { ok: true, ts: "1700.101" }
  })
  const markdown = "| A | B |\n|---|---|\n| 1 | 2 |"
  assert.equal(await deliverSlackReply("bot-oauth-token", target, markdown), "1700.101")
  assert.deepEqual(payloads(calls).map(payload => Boolean(payload.blocks)), [true, false])
  assert.equal(payloads(calls)[1].text, formatSlackReply(markdown))
  failure = new WebAPIPlatformError({ ok: false, error: "channel_not_found" })
  await assert.rejects(deliverSlackReply("bot-oauth-token", target, markdown), /channel_not_found/)
  assert.equal(calls.mock.callCount(), 3)
  let posts = 0
  assert.equal(await postWithTables(undefined, async blocks => { posts++; return blocks }), undefined)
  assert.equal(posts, 1)
})

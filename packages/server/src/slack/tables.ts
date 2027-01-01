import { hasVisibleText } from "@moyai/shared"
import { WebAPIPlatformError, type KnownBlock, type RichTextBlock, type TableBlock } from "@slack/web-api"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import { unified } from "unified"

// The same parser slackify-markdown uses, so both agree on what is a table.
const parser = unified().use(remarkParse).use(remarkGfm)
type Node = ReturnType<typeof parser.parse>["children"][number]
type Table = Extract<Node, { type: "table" }>
type Inline = Table["children"][number]["children"][number]["children"][number]
type Span = Extract<RichTextBlock["elements"][number], { type: "rich_text_section" }>["elements"][number]
type Style = { bold?: true; italic?: true; strike?: true; code?: true }

// Slack's documented limits for table blocks and for the blocks around them.
// One of a message's 50 blocks is left for the caller's session link.
const maxRows = 100, maxColumns = 20, maxTableChars = 10_000, maxBlocks = 49, maxSectionChars = 3000

function plain(node: Inline): string {
  if ("value" in node) return node.value
  if ("children" in node) return node.children.map(plain).join("")
  return "alt" in node && node.alt ? node.alt : ""
}

function spans(node: Inline, style: Style): Span[] {
  const styled = Object.keys(style).length ? { style } : {}
  switch (node.type) {
    case "strong": return node.children.flatMap(child => spans(child, { ...style, bold: true }))
    case "emphasis": return node.children.flatMap(child => spans(child, { ...style, italic: true }))
    case "delete": return node.children.flatMap(child => spans(child, { ...style, strike: true }))
    case "inlineCode": return [{ type: "text", text: node.value, style: { ...style, code: true } }]
    case "break": return [{ type: "text", text: "\n" }]
    // Rich text shows mrkdwn literally, so a mention needs its own element. Broadcasts stay literal.
    case "text": return node.value.split(/(<[@#][A-Z0-9]+(?:\|[^<>]*)?>)/).flatMap((part, index): Span[] => {
      if (!part) return []
      if (index % 2 === 0) return [{ type: "text", text: part, ...styled }]
      const id = part.slice(2, -1).split("|")[0]
      return [part[1] === "@" ? { type: "user", user_id: id } : { type: "channel", channel_id: id }]
    })
    case "link": {
      const text = plain(node) || node.url
      // Slack rejects the whole message for a link it cannot open.
      return [/^(https?:\/\/|mailto:)/i.test(node.url) ? { type: "link", url: node.url, text, ...styled } : { type: "text", text, ...styled }]
    }
    default: {
      const text = plain(node)
      return text ? [{ type: "text", text, ...styled }] : []
    }
  }
}

function defines(nodes: readonly { type: string; children?: unknown }[]): boolean {
  return nodes.some(node => node.type === "definition" || (Array.isArray(node.children) && defines(node.children)))
}

/** A native table, or undefined when Slack would reject it. `budget` is the characters left for this message. */
function tableBlock(table: Table, budget: { chars: number }): TableBlock | undefined {
  const columns = table.children[0]?.children.length ?? 0
  if (!columns || columns > maxColumns || table.children.length > maxRows) return
  const rows = table.children.map(row => Array.from({ length: columns }, (_, column): TableBlock["rows"][number][number] => {
    const elements = (row.children[column]?.children ?? []).flatMap(child => spans(child, {}))
    budget.chars -= elements.reduce((sum, element) => sum + ("text" in element && element.text ? element.text.length : 0), 0)
    return elements.length
      ? { type: "rich_text", elements: [{ type: "rich_text_section", elements }] }
      : { type: "raw_text", text: " " }
  }))
  if (budget.chars < 0) return
  return {
    type: "table",
    // Unwrapped cells are cut off at the column width.
    column_settings: Array.from({ length: columns }, (_, column) => {
      const align = table.align?.[column]
      return { is_wrapped: true, ...(align && { align }) }
    }),
    rows,
  }
}

/**
 * Blocks that show a reply's Markdown tables as native Slack tables, with the
 * text around them formatted by `format` and kept in order. `format` must
 * return nothing for a part it empties. Undefined when the reply has no table
 * or Slack would reject the result, so it posts as text.
 */
export function slackTableBlocks(text: string, format: (markdown: string) => string): KnownBlock[] | undefined {
  if (!text.includes("|")) return
  try {
    // Only top-level tables: one inside a list or a quote stays in its text.
    const { children } = parser.parse(text)
    const tables = children.filter((node): node is Table => node.type === "table")
    // A reference link is resolved against the whole reply, which the parts no longer are.
    if (!tables.length || defines(children)) return
    const blocks: KnownBlock[] = []
    const budget = { chars: maxTableChars }
    let oversized = false
    const prose = (from: number, to?: number) => {
      const body = format(text.slice(from, to))
      if (!hasVisibleText(body)) return
      if (body.length > maxSectionChars) oversized = true
      blocks.push({ type: "section", text: { type: "mrkdwn", text: body } })
    }
    let offset = 0
    for (const table of tables) {
      const block = tableBlock(table, budget)
      if (!block) return
      prose(offset, table.position!.start.offset)
      blocks.push(block)
      offset = table.position!.end.offset!
    }
    prose(offset)
    return oversized || blocks.length > maxBlocks ? undefined : blocks
  } catch {
    return
  }
}

/** Posts with table blocks, and as plain text when Slack refuses them, so a table never costs the post. */
export async function postWithTables<T>(blocks: KnownBlock[] | undefined, post: (blocks?: KnownBlock[]) => Promise<T>): Promise<T> {
  if (!blocks) return post()
  try {
    return await post(blocks)
  } catch (error) {
    if (!(error instanceof WebAPIPlatformError) || !/^invalid_(blocks|attachments)/.test(error.data.error)) throw error
    return post()
  }
}

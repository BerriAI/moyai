import { WebAPIPlatformError, type KnownBlock } from "@slack/web-api"
import { hasVisibleText } from "@moyai/shared"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import { slackifyMarkdown } from "slackify-markdown"
import { unified } from "unified"
import { WorkspaceError } from "../workspace/messages.js"
import { definitelyRejected, UnpublishedDeliveryError } from "./delivery.js"

// Slack's limits: characters in one section, characters across a message's markdown blocks, and blocks in a message.
const sectionLimit = 3_000
const markdownLimit = 12_000
const blockLimit = 50

const parser = unified().use(remarkParse).use(remarkGfm)

function toMrkdwn(text: string) {
  try {
    return slackifyMarkdown(text).trimEnd()
  } catch {
    // An unparseable link must not prevent delivery of the reply.
    return text
  }
}

export function formatSlackBody(text: string) {
  return toMrkdwn(text) || text
}

// Slack's own <target|label> syntax splits a table row at its pipe, so write it without one.
function unpipeLink(match: string, target: string, label: string) {
  if (/^(?:https?:\/\/|mailto:)\S+$/.test(target)) {
    const url = target.replaceAll("(", "%28").replaceAll(")", "%29")
    return `[${label.replace(/\\?([[\]`*_~\\])/g, "\\$1")}](${url})`
  }
  // Slack fills in names for mentions. A date falls back to its label.
  if (target.startsWith("!date^")) return label
  return /^[@#!]/.test(target) ? `<${target}>` : match
}

// Inline code stays as typed. It runs from one string of backticks to the next of the same length.
function unpipeRow(row: string) {
  const token = /(`+)|<([^<>|]+?)\\?\|([^<>|]+)>/g
  const ticks = [...row.matchAll(/`+/g)]
  let result = ""
  let from = 0
  for (let match = token.exec(row); match; match = token.exec(row)) {
    const { 0: found, 1: open, 2: target, 3: label, index } = match
    result += row.slice(from, index)
    from = token.lastIndex
    if (open) {
      const close = ticks.find(run => run.index > index && run[0].length === open.length)
      if (close) from = close.index + open.length
      result += row.slice(index, from)
    } else result += unpipeLink(found, target, label)
    token.lastIndex = from
  }
  return result + row.slice(from)
}

// Only table rows change. A split header row leaves its table parsed as a paragraph, so repair
// paragraphs too, then keep the repair on just the lines the parser now reads as tables.
function unpipeTables(text: string) {
  for (const { type, position } of parser.parse(text).children.reverse()) {
    if (type !== "table" && type !== "paragraph") continue
    const [start, end] = [position!.start.offset!, position!.end.offset!]
    const lines = text.slice(start, end).split("\n")
    const repaired = lines.map(unpipeRow)
    if (repaired.every((line, index) => line === lines[index])) continue
    for (const node of parser.parse(repaired.join("\n")).children) {
      if (node.type !== "table") continue
      const first = node.position!.start.line - 1
      const rows = repaired.slice(first, node.position!.end.line)
      lines.splice(first, rows.length, ...rows)
    }
    text = text.slice(0, start) + lines.join("\n") + text.slice(end)
  }
  return text
}

export function withSessionLink(body: string, link?: string) {
  if (!link) return body
  body = body.trimEnd()
  // Slack strips zero-width characters on chat.postMessage, so an
  // invisible-only body would deliver as a bare link. Send just the link.
  return hasVisibleText(body) ? `${body}${body.includes("\n") ? "\n" : " "}${link}` : link
}

export function formatSlackReply(text: string, link?: string) {
  return withSessionLink(formatSlackBody(text), link)
}

/**
 * Blocks for a reply that contains a table, which Slack's mrkdwn cannot show.
 * Tables go in markdown blocks and everything else keeps its mrkdwn formatting.
 * Returns undefined when the reply has no table or cannot fit in blocks.
 */
export function slackTableBlocks(text: string, link?: string, sanitize = (value: string) => value): KnownBlock[] | undefined {
  text = unpipeTables(text)
  const { children } = parser.parse(text)
  if (!children.some(node => node.type === "table")) return
  const source = (node: typeof children[number]) => text.slice(node.position!.start.offset, node.position!.end.offset)
  // Links can point at definitions anywhere in the reply, so each part carries them all.
  const definitions = children.filter(node => node.type === "definition").map(source)
  const withDefinitions = (part: string) => [part, ...definitions].join("\n\n")

  const parts: { table: boolean; text: string }[] = []
  for (const node of children) {
    if (node.type === "definition") continue
    if (node.type === "table") {
      parts.push({ table: true, text: sanitize(withDefinitions(source(node))) })
      continue
    }
    const prose = sanitize(toMrkdwn(withDefinitions(source(node))))
    if (!hasVisibleText(prose)) continue
    const last = parts.at(-1)
    if (last && !last.table && last.text.length + prose.length + 2 <= sectionLimit) last.text += `\n\n${prose}`
    else parts.push({ table: false, text: prose })
  }
  if (link) {
    const last = parts.at(-1)!
    const linked = withSessionLink(last.text, link)
    if (!last.table && linked.length <= sectionLimit) last.text = linked
    else parts.push({ table: false, text: link })
  }

  const tableLength = parts.reduce((total, part) => total + (part.table ? part.text.length : 0), 0)
  if (parts.length > blockLimit || tableLength > markdownLimit
    || parts.some(part => !part.table && part.text.length > sectionLimit)) return
  return parts.map(part => part.table
    ? { type: "markdown", text: part.text }
    : { type: "section", text: { type: "mrkdwn", text: part.text }, expand: true })
}

/**
 * Posts with table blocks, or as text alone if Slack refuses the blocks. A refusal means nothing was posted.
 * `recheck` runs before that second post, since the destination may have changed since the first.
 */
export async function withTableBlocks<T>(
  blocks: KnownBlock[] | undefined, post: (blocks?: KnownBlock[]) => Promise<T>, recheck?: () => Promise<void>,
) {
  try {
    return await post(blocks)
  } catch (error) {
    if (!blocks || !(error instanceof WebAPIPlatformError)
      || !["invalid_blocks", "invalid_blocks_format", "msg_blocks_too_long"].includes(error.data.error)) throw error
    console.warn(`Slack refused table blocks: ${error.data.error}`)
  }
  await recheck?.().catch(error => {
    // Nothing was posted, so the caller can safely try again.
    if (definitelyRejected(error)) throw error
    throw new UnpublishedDeliveryError(error instanceof WorkspaceError ? error.message : "Could not recheck the Slack destination. Try again.",
      error instanceof WorkspaceError ? error.statusCode : 503)
  })
  return post()
}

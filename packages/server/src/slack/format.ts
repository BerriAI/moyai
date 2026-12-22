import { WebAPIPlatformError, type KnownBlock } from "@slack/web-api"
import { hasVisibleText } from "@moyai/shared"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import { slackifyMarkdown } from "slackify-markdown"
import { unified } from "unified"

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

// Slack's own <target|label> syntax would split a table row at its pipe, so write it as Markdown.
// Matching code first leaves it as typed.
const labeledTarget = /(`+)[\s\S]*?\1|<((?:https?:\/\/|mailto:)[^<>|\s]+?)\\?\|([^<>|\n]+)>|<([@#]\w+|!(?:here|channel|everyone|subteam\^\w+))\\?\|[^<>|\n]*>/g

function unpipeSlackLinks(text: string) {
  return text.replace(labeledTarget, (match, code?: string, url?: string, label?: string, mention?: string) => {
    if (code) return match
    if (mention) return `<${mention}>`
    const target = url!.replace(/[()]/g, char => char === "(" ? "%28" : "%29")
    return `[${label!.replace(/\\?([[\]])/g, "\\$1")}](${target})`
  })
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
  text = unpipeSlackLinks(text)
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

/** Posts with table blocks, or as text alone if Slack refuses the blocks. A refusal means nothing was posted. */
export async function withTableBlocks<T>(blocks: KnownBlock[] | undefined, post: (blocks?: KnownBlock[]) => Promise<T>) {
  try {
    return await post(blocks)
  } catch (error) {
    if (!blocks || !(error instanceof WebAPIPlatformError)
      || !["invalid_blocks", "invalid_blocks_format", "msg_blocks_too_long"].includes(error.data.error)) throw error
    console.warn(`Slack refused table blocks: ${error.data.error}`)
    return post()
  }
}

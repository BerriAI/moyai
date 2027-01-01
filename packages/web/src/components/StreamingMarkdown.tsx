import React from "react"
import type { UrlTransform } from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import { unified } from "unified"
import { Markdown } from "./Markdown"

// The block grammar `Markdown` uses for a reply. Only asked where top-level blocks start, never for output.
const blocks = unified().use(remarkParse).use(remarkGfm)

type Node = { type: string; lang?: string | null; children?: Node[]; position?: { start: { offset?: number } } }

/**
 * A link or footnote definition changes how text anywhere in the reply reads, so one rules out drawing in parts.
 * This matches every definition and more: a `[` opening a line, inside any quote or list, with `]:` after it.
 * The parser then says whether it is one.
 */
const definitionLike = /^[ \t>*+\-\d.)]*\[[^]{1,1000}?\]:/m

/** The top-level blocks of a text. */
const top = (text: string) => (blocks.parse(text) as Node).children ?? []
/** What blocks are, apart from where they are. */
const shape = (nodes: Node[]) => JSON.stringify(nodes, (key, value) => key === "position" ? undefined : value)

const afterBlankLine = /(?:^|[\r\n])[ \t]*(?:\r\n|\n|\r)$/
/** The first or last block inside a block, down to one that holds no other. */
const edge = (node: Node, at: 0 | -1): Node => node.children?.length ? edge(node.children.at(at)!, at) : node
/** Code with no language may be indented code. Fenced code without one is treated the same. */
const indented = (node: Node) => node.type === "code" && !node.lang

function defines(node: Node): boolean {
  return node.type === "definition" || node.type === "footnoteDefinition" || Boolean(node.children?.some(defines))
}

/** A reply that is still arriving, cut where its finished top-level blocks end. */
export interface StreamedParts {
  text: string
  /** Finished blocks, then the part that can still change. Drawn one after another they equal `text` drawn once. */
  parts: string[]
  /** Where the last part starts. */
  start: number
  /** No block is looked for until this much of the text is complete lines. */
  due: number
  /** The text cannot be drawn in parts. */
  whole: boolean
}

/**
 * Cuts a growing reply into parts whose Markdown is the same drawn apart as drawn together, so only the last part
 * is parsed again when more text arrives. Pass the previous result back in: earlier parts are kept as they are.
 */
export function streamedParts(previous: StreamedParts | undefined, text: string): StreamedParts {
  const lines = text.lastIndexOf("\n") + 1
  // Text that was not built on the last one starts over. It is cut only once it grows, so a reply that was
  // stopped long ago is parsed once, as before.
  if (!previous || !text.startsWith(previous.text)) return { text, parts: [text], start: 0, due: lines + 1, whole: false }
  if (text === previous.text) return previous
  const whole = { text, parts: [text], start: 0, due: 0, whole: true }
  if (previous.whole) return whole
  // Checked on every change, unfinished last line included: a definition applies from the moment it can be read.
  const open = text.slice(previous.start)
  if (definitionLike.test(open) && top(open).some(defines)) return whole
  const settled = previous.parts.slice(0, -1)
  const keep = (start: number, due: number) => ({ text, parts: [...settled, start === previous.start ? open : text.slice(start)], start, due, whole: false })
  if (lines < previous.due) return keep(previous.start, previous.due)
  // Only whole lines count: a line still arriving can turn out to belong to the block before it.
  const region = text.slice(previous.start, lines)
  const children = top(region)
  // Raw HTML is drawn as bare text with no element of its own, which the spacing between parts cannot follow.
  if (children.some(child => child.type === "html" || defines(child))) return whole
  // Every block but the last is closed for good, so the text can be cut where one starts. The parser does not
  // always read a block alone as it reads it after others, so a cut is only made where that is sure: after a
  // blank line, away from indented code, which it keeps open past blank lines, and where both sides parsed
  // apart are the blocks they were together.
  for (let index = children.length - 1; index > 0 && index >= children.length - 3; index--) {
    let cut = children[index].position?.start.offset ?? 0
    while (cut > 0 && (region[cut - 1] === " " || region[cut - 1] === "\t")) cut--
    if (!afterBlankLine.test(region.slice(0, cut)) || indented(edge(children[index - 1], -1)) || indented(edge(children[index], 0))) continue
    if (shape([...top(region.slice(0, cut)), ...top(region.slice(cut))]) !== shape(children)) continue
    settled.push(region.slice(0, cut))
    return keep(previous.start + cut, lines + 1)
  }
  // Nothing closed: wait for a quarter more text, so one long block is not searched on every line.
  return keep(previous.start, lines + Math.max(1, region.length >> 2))
}

/** Draws a reply that is still arriving. Blocks that are finished keep their parsed form while the rest streams in. */
export const StreamingMarkdown = React.memo(function StreamingMarkdown({ text, urlTransform }: { text: string; urlTransform?: UrlTransform }) {
  const streamed = React.useRef<StreamedParts>(undefined)
  // Kept across renders only to save work: any earlier result gives parts that draw the same.
  streamed.current = streamedParts(streamed.current, text)
  return <div className="markdown-stream">
    {streamed.current.parts.map((part, index) => <Markdown key={index} text={part} mentions urlTransform={urlTransform} />)}
  </div>
})

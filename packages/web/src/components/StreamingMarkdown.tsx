import React from "react"
import type { UrlTransform } from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import { unified } from "unified"
import { Markdown } from "./Markdown"

// The block grammar `Markdown` uses for a reply. Only asked where top-level blocks start, never for output.
const blocks = unified().use(remarkParse).use(remarkGfm)

type Node = { type: string; children?: Node[]; position?: { start: { offset?: number } } }

/**
 * A link or footnote definition changes how text anywhere in the reply reads, so one rules out drawing in parts.
 * This matches every definition and more: a `[` opening a line, inside any quote or list, with `]:` after it.
 * The parser then says whether it is one.
 */
const definitionLike = /^[ \t>*+\-\d.)]*\[[^]{1,1000}?\]:/m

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
  if (definitionLike.test(open) && defines(blocks.parse(open) as Node)) return whole
  const settled = previous.parts.slice(0, -1)
  const keep = (start: number, due: number) => ({ text, parts: [...settled, start === previous.start ? open : text.slice(start)], start, due, whole: false })
  if (lines < previous.due) return keep(previous.start, previous.due)
  // Only whole lines count: a line still arriving can turn out to belong to the block before it.
  const tree = blocks.parse(text.slice(previous.start, lines)) as Node
  const children = tree.children ?? []
  // Raw HTML is drawn as bare text with no element of its own, which the spacing between parts cannot follow.
  if (defines(tree) || children.some(child => child.type === "html")) return whole
  const last = children.length > 1 ? children.at(-1)!.position?.start.offset : undefined
  // Every block but the last is closed for good. The last one starts on its own line, indent included.
  const cut = last === undefined ? 0 : text.lastIndexOf("\n", previous.start + last - 1) + 1
  // Nothing closed: wait for a quarter more text, so one long block is not searched on every line.
  if (cut <= previous.start) return keep(previous.start, lines + Math.max(1, (lines - previous.start) >> 2))
  settled.push(text.slice(previous.start, cut))
  return keep(cut, lines + 1)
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

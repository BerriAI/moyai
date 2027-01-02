import React from "react"
import { $createRangeSelection, $getRoot, $isElementNode, $isTextNode, $setSelection, DecoratorNode, type NodeKey } from "lexical"
import type { Mention } from "@moyai/shared"
import { InlineMention, refText, type DraftRef, type MessageDraft } from "./Mention"

// The editor treats the icon and label as one unit for movement, undo and
// deletion. Plain-text copy and the harness prompt retain the / or @ prefix.
export class MentionNode extends DecoratorNode<React.ReactNode> {
  static getType() { return "moyai-mention" }
  static clone(node: MentionNode) { return new MentionNode(node.item, node.__key) }
  constructor(readonly item: DraftRef, key?: NodeKey) { super(key) }
  getTextContent() { return refText(this.item) }
  isInline() { return true }
  createDOM() {
    const span = document.createElement("span")
    span.contentEditable = "false"
    return span
  }
  updateDOM() { return false }
  decorate() { return <InlineMention item={this.item} /> }
}

/** Fill an empty editor with a draft from $readDraft. */
export function $writeDraft({ text, mentions, people = [] }: MessageDraft) {
  const end = $getRoot().selectEnd()
  let cursor = 0
  const held = [...mentions, ...people.map(person => ({ kind: "person" as const, ...person }))].sort((a, b) => a.start - b.start)
  for (const { start, ...item } of held) {
    end.insertRawText(text.slice(cursor, start))
    end.insertNodes([new MentionNode(item)])
    cursor = start + refText(item).length
  }
  end.insertRawText(text.slice(cursor))
}

/** Adds words after what is already written, such as a dictated sentence. */
export function $appendText(text: string) {
  const held = $getRoot().getTextContent()
  $getRoot().selectEnd().insertRawText(held.trim() && !/\s$/.test(held) ? ` ${text}` : text)
}

/** Puts the caret, or a selection, where a plain box had it: at these places in the text $readDraft gives. The
    selection runs from `anchor` to `focus`, the end that moves when it is extended, so one made backward stays so. */
export function $selectDraft(anchor: number, focus: number) {
  const blocks = $getRoot().getChildren()
  // A mention is one unit in the editor and several letters in a plain box. A selection that begins inside one
  // takes it in from its start, and anything else inside one lands after it.
  const point = (offset: number, opens = false) => {
    let at = 0
    for (const [index, block] of blocks.entries()) {
      // Blocks are a line apart in the text.
      if (index) at++
      if (!$isElementNode(block)) continue
      const nodes = block.getChildren()
      for (const [position, node] of nodes.entries()) {
        const length = node.getTextContent().length
        if ($isTextNode(node) && offset <= at + length) return { key: node.getKey(), offset: Math.max(0, offset - at), type: "text" as const }
        // A line break or a mention is one unit, so the caret goes before it or after it.
        if (offset <= at || (opens && !$isTextNode(node) && offset < at + length)) return { key: block.getKey(), offset: position, type: "element" as const }
        at += length
      }
      if (offset <= at || index === blocks.length - 1) return { key: block.getKey(), offset: nodes.length, type: "element" as const }
    }
  }
  const from = point(anchor, anchor < focus), to = point(focus, focus < anchor)
  if (!from || !to) return void $getRoot().selectEnd()
  const selection = $createRangeSelection()
  selection.anchor.set(from.key, from.offset, from.type)
  selection.focus.set(to.key, to.offset, to.type)
  $setSelection(selection)
}

export function $readDraft(): MessageDraft {
  let text = ""
  const mentions: Mention[] = []
  const people: NonNullable<MessageDraft["people"]> = []
  for (const block of $getRoot().getChildren()) {
    if (text) text += "\n"
    for (const node of $isElementNode(block) ? block.getChildren() : [block]) {
      if (node instanceof MentionNode) {
        const { item } = node
        if (item.kind === "person") people.push({ name: item.name, email: item.email, start: text.length })
        else mentions.push({ ...item, start: text.length })
      }
      text += node.getTextContent()
    }
  }
  return { text, mentions, ...(people.length && { people }) }
}

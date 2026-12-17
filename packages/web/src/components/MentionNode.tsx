import React from "react"
import { $getRoot, $isElementNode, DecoratorNode, type NodeKey } from "lexical"
import { mentionText, type Mention, type MentionRef } from "@commit/shared"
import { InlineMention, type MessageDraft } from "./Mention"

// The editor treats the icon and label as one unit for movement, undo and
// deletion. Plain-text copy and the harness prompt retain the / or @ prefix.
export class MentionNode extends DecoratorNode<React.ReactNode> {
  static getType() { return "commit-mention" }
  static clone(node: MentionNode) { return new MentionNode(node.item, node.__key) }
  constructor(readonly item: MentionRef, key?: NodeKey) { super(key) }
  getTextContent() { return mentionText(this.item) }
  isInline() { return true }
  createDOM() {
    const span = document.createElement("span")
    span.contentEditable = "false"
    return span
  }
  updateDOM() { return false }
  decorate() { return <InlineMention item={this.item} /> }
}

export function $readDraft(): MessageDraft {
  let text = ""
  const mentions: Mention[] = []
  for (const block of $getRoot().getChildren()) {
    if (text) text += "\n"
    for (const node of $isElementNode(block) ? block.getChildren() : [block]) {
      if (node instanceof MentionNode) mentions.push({ ...node.item, start: text.length })
      text += node.getTextContent()
    }
  }
  return { text, mentions }
}

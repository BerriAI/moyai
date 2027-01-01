import assert from "node:assert/strict"
import test from "node:test"
import type { MessageDraft } from "../src/components/Mention"

// Lexical's development build refuses nodes without JSON import, which the composer never uses.
process.env.NODE_ENV = "production"
const { createEditor } = await import("lexical")
const { $readDraft, $writeDraft, MentionNode } = await import("../src/components/MentionNode")

const connector = { kind: "connector", name: "github" } as const

for (const [name, draft] of Object.entries<MessageDraft>({
  "plain lines": { text: "first\n\n  third\tend ", mentions: [] },
  "mentions at either end": { text: "@github and\nthen @github", mentions: [{ ...connector, start: 0 }, { ...connector, start: 17 }] },
  "adjacent mentions": { text: "ask @github@github now", mentions: [{ ...connector, start: 4 }, { ...connector, start: 11 }] },
})) test(`a restored draft reads back unchanged: ${name}`, () => {
  const editor = createEditor({ nodes: [MentionNode], onError: error => { throw error } })
  editor.update(() => $writeDraft(draft), { discrete: true })
  assert.deepEqual(editor.read($readDraft), draft)
})

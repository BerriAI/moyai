import assert from "node:assert/strict"
import test from "node:test"
import type { MessageDraft } from "../src/components/Mention"

// Lexical's development build refuses nodes without JSON import, which the composer never uses.
process.env.NODE_ENV = "production"
const { createEditor } = await import("lexical")
const { $getSelection, $isRangeSelection } = await import("lexical")
const { $appendText, $readDraft, $selectDraft, $writeDraft, MentionNode } = await import("../src/components/MentionNode")

const connector = { kind: "connector", name: "github" } as const

for (const [name, draft] of Object.entries<MessageDraft>({
  "plain lines": { text: "first\n\n  third\tend ", mentions: [] },
  "mentions at either end": { text: "@github and\nthen @github", mentions: [{ ...connector, start: 0 }, { ...connector, start: 17 }] },
  "adjacent mentions": { text: "ask @github@github now", mentions: [{ ...connector, start: 4 }, { ...connector, start: 11 }] },
  "a teammate": { text: "@Tin Nguyen can you look?", mentions: [], people: [{ name: "Tin Nguyen", email: "tin@example.test", start: 0 }] },
  "the same teammate twice, between connectors": {
    text: "@github @Moe and @Moe see @github", mentions: [{ ...connector, start: 0 }, { ...connector, start: 26 }],
    people: [{ name: "Moe", email: "moe@example.test", start: 8 }, { name: "Moe", email: "moe@example.test", start: 17 }],
  },
})) test(`a restored draft reads back unchanged: ${name}`, () => {
  const editor = createEditor({ nodes: [MentionNode], onError: error => { throw error } })
  editor.update(() => $writeDraft(draft), { discrete: true })
  assert.deepEqual(editor.read($readDraft), draft)
})

test("dictated words go after what is written, mentions kept", () => {
  const editor = createEditor({ nodes: [MentionNode], onError: error => { throw error } })
  editor.update(() => $appendText("Run the tests."), { discrete: true })
  assert.deepEqual(editor.read($readDraft), { text: "Run the tests.", mentions: [] })
  editor.update(() => $appendText("Then push."), { discrete: true })
  assert.equal(editor.read($readDraft).text, "Run the tests. Then push.")
  const mentioned = createEditor({ nodes: [MentionNode], onError: error => { throw error } })
  mentioned.update(() => $writeDraft({ text: "ask @github ", mentions: [{ ...connector, start: 4 }] }), { discrete: true })
  mentioned.update(() => $appendText("about the build"), { discrete: true })
  assert.deepEqual(mentioned.read($readDraft), { text: "ask @github about the build", mentions: [{ ...connector, start: 4 }] })
})

test("a caret or selection from a plain box lands at the same place in the editor", () => {
  // What typing does next shows where the caret is: the words go in there, over any selection.
  const select = (draft: MessageDraft, anchor: number, focus: number) => {
    const editor = createEditor({ nodes: [MentionNode], onError: error => { throw error } })
    editor.update(() => $writeDraft(draft), { discrete: true })
    editor.update(() => $selectDraft(anchor, focus), { discrete: true })
    return editor
  }
  const typed = (draft: MessageDraft, anchor: number, focus = anchor) => {
    const editor = select(draft, anchor, focus)
    editor.update(() => { $getSelection()!.insertText("|") }, { discrete: true })
    return editor.read($readDraft).text
  }
  const plain = { text: "first\n\n  third\tend", mentions: [] }
  for (let at = 0; at <= plain.text.length; at++) {
    assert.equal(typed(plain, at), `${plain.text.slice(0, at)}|${plain.text.slice(at)}`, `caret at ${at}`)
  }
  assert.equal(typed(plain, 2, 9), "fi|third\tend")
  assert.equal(typed(plain, 9, 2), "fi|third\tend")
  // A selection made right to left keeps growing leftward, so the end that moves has to stay the same one.
  const backward = (anchor: number, focus: number) => select(plain, anchor, focus).read(() => {
    const selection = $getSelection()
    return $isRangeSelection(selection) && selection.isBackward()
  })
  assert.deepEqual([backward(9, 2), backward(2, 9)], [true, false])
  assert.equal(typed({ text: "", mentions: [] }, 0), "|")
  // A mention is one unit, so a caret is only ever before it or after it.
  const mentioned = { text: "ask @github now", mentions: [{ ...connector, start: 4 }] }
  assert.equal(typed(mentioned, 4), "ask |@github now")
  assert.equal(typed(mentioned, 11), "ask @github| now")
  assert.equal(typed(mentioned, 13), "ask @github n|ow")
  assert.equal(typed(mentioned, 7), "ask @github| now")
  // A plain box shows a mention as letters, so a selection can begin or end among them. It takes the whole mention.
  assert.equal(typed(mentioned, 6, 13), "ask |ow")
  assert.equal(typed(mentioned, 13, 6), "ask |ow")
  assert.equal(typed(mentioned, 5, 8), "ask | now")
  assert.equal(typed(mentioned, 2, 8), "as| now")
})

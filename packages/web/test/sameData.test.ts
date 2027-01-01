import assert from "node:assert/strict"
import test from "node:test"
import { keepSame, sameData } from "../src/sameData"

interface Row {
  id: string; title: string; pinned: boolean; lastUserMessage: { text: string; at: string } | null
  pullRequests: { number: number; state: string }[]; goal?: null; needsYou?: string
}
const list = (): Row[] => [
  { id: "one", title: "Fix the test", pinned: false, lastUserMessage: { text: "go", at: "2027-01-01T10:00:00Z" }, pullRequests: [{ number: 7, state: "open" }], goal: null },
  { id: "two", title: "Ship it", pinned: true, lastUserMessage: null, pullRequests: [] },
]

test("an answer that says the same leaves what was held, and any difference takes the answer", () => {
  const held = list()
  assert.equal(keepSame(held, list()), held)
  const cases: ((sessions: Row[]) => unknown)[] = [
    sessions => { sessions[1].title = "Ship it now" },
    sessions => { sessions[0].lastUserMessage!.text = "stop" },
    sessions => { sessions[0].pullRequests[0].state = "merged" },
    sessions => { sessions[0].pullRequests.push({ number: 8, state: "open" }) },
    sessions => sessions.pop(),
    sessions => sessions.reverse(),
    sessions => { sessions[0].goal = undefined },
    sessions => { delete sessions[0].goal },
    sessions => { sessions[1].needsYou = "Pick one" },
  ]
  for (const change of cases) {
    const answer = list()
    change(answer)
    assert.equal(keepSame(held, answer), answer, String(change))
    assert.equal(keepSame(answer, held), held, String(change))
  }
})

test("keys in another order are the same data, and a missing key is not an undefined one", () => {
  assert.ok(sameData({ a: 1, b: [1, { c: null }] }, { b: [1, { c: null }], a: 1 }))
  assert.ok(!sameData({ a: undefined }, {}))
  assert.ok(!sameData({ a: undefined }, { b: undefined }))
  assert.ok(!sameData(null, {}))
  assert.ok(!sameData([], {}))
  assert.ok(!sameData([1], { 0: 1 }))
  assert.ok(sameData(undefined, undefined))
  assert.ok(!sameData(undefined, null))
})

test("values that are not plain data are only the same when they are one object", () => {
  const seen = new Set(["one"])
  assert.ok(sameData({ seen }, { seen }))
  assert.ok(!sameData({ seen }, { seen: new Set(["one"]) }))
  assert.ok(!sameData(new Map([["a", 1]]), new Map([["b", 2]])))
  assert.ok(!sameData(new Date(0), new Date(1)))
})

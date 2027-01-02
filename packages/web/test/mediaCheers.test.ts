import assert from "node:assert/strict"
import test from "node:test"
import { cheerLine, heardCheer, shownCheers } from "../src/components/mediaCheers"

const tin = { userId: "tin", name: "Tin Nguyen" }
const ana = { userId: "ana", name: "Ana Ruiz" }
const people = (count: number) => Array.from({ length: count }, (_, at) => ({ userId: `user-${at}`, name: `Person${at} Last` }))

test("the line names up to three people by first name, calls the reader You, and counts the rest", () => {
  assert.equal(cheerLine([tin]).text, "Tin cheered")
  assert.equal(cheerLine([tin], "tin").text, "You cheered")
  assert.equal(cheerLine([tin, ana], "ana").text, "Tin, You cheered")
  assert.equal(cheerLine(people(3)).text, "Person0, Person1, Person2 cheered")
  const many = cheerLine(people(5))
  assert.equal(many.text, "Person0, Person1, Person2 +2 cheered")
  assert.equal(many.named.length, 3)
  // Everyone is still named in full for a screen reader and the pointer hint.
  assert.equal(many.everyone, "Person0 Last, Person1 Last, Person2 Last, Person3 Last and Person4 Last cheered")
  assert.equal(cheerLine([tin]).everyone, "Tin Nguyen cheered")
  assert.equal(cheerLine([tin, ana], "tin").everyone, "You and Ana Ruiz cheered")
})

test("a person without a usable name is a teammate, and one known by email is called by its first part", () => {
  assert.equal(cheerLine([{ userId: "x", name: "  " }]).text, "A teammate cheered")
  assert.equal(cheerLine([{ userId: "x", name: "  " }]).everyone, "A teammate cheered")
  assert.equal(cheerLine([{ userId: "x", name: "tin@example.test" }]).text, "tin cheered")
  assert.equal(cheerLine([{ userId: "x", name: "tin@example.test" }]).everyone, "tin@example.test cheered")
})

test("a session without cheering shows none, and one with it starts empty", () => {
  assert.equal(shownCheers({ latestEventSeq: 4 }, {}), undefined)
  assert.deepEqual(shownCheers({ latestEventSeq: 4, cheers: {} }, {}), {})
})

test("what the page heard after the session was read replaces what it was read with, file by file", () => {
  const session = { latestEventSeq: 4, cheers: { "a.png": [tin], "b.png": [ana] } }
  let heard = heardCheer({}, "a.png", 5, [tin, ana])
  assert.deepEqual(shownCheers(session, heard), { "a.png": [tin, ana], "b.png": [ana] })
  // An older word on the same file, such as a replayed event or a slow answer, does not undo a newer one.
  assert.equal(heardCheer(heard, "a.png", 5, [tin]), heard)
  assert.equal(heardCheer(heard, "a.png", 3, []), heard)
  // The last cheer taken back removes the file's line.
  heard = heardCheer(heard, "b.png", 6, [])
  assert.deepEqual(shownCheers(session, heard), { "a.png": [tin, ana] })
  // A later read of the session already holds all of this, and stands on its own.
  assert.deepEqual(shownCheers({ latestEventSeq: 6, cheers: { "a.png": [ana] } }, heard), { "a.png": [ana] })
  // A session read before it had cheering gains it with the first cheer heard.
  assert.deepEqual(shownCheers({ latestEventSeq: 4 }, heardCheer({}, "a.png", 5, [tin])), { "a.png": [tin] })
})

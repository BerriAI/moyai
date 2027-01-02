import assert from "node:assert/strict"
import test from "node:test"
import { createSlot } from "../src/slots"

test("a slot lists its entries in the order they were registered", () => {
  const slot = createSlot<{ id: string; label: string }>("test.slot")
  slot.register({ id: "files", label: "Files" })
  slot.register({ id: "media", label: "Media" })
  assert.equal(slot.name, "test.slot")
  assert.deepEqual(slot.list().map(entry => entry.id), ["files", "media"])
  assert.equal(slot.get("media")?.label, "Media")
  assert.equal(slot.get("missing"), undefined)
})

test("a slot refuses a second entry with the same id", () => {
  const slot = createSlot<{ id: string }>("test.slot")
  slot.register({ id: "files" })
  assert.throws(() => slot.register({ id: "files" }), /test\.slot already has an entry named "files"/)
  assert.deepEqual(slot.list().map(entry => entry.id), ["files"])
})

test("unregistering removes only that entry and leaves earlier lists unchanged", () => {
  const slot = createSlot<{ id: string }>("test.slot")
  slot.register({ id: "files" })
  const remove = slot.register({ id: "media" })
  const before = slot.list()
  remove()
  remove()
  assert.deepEqual(before.map(entry => entry.id), ["files", "media"])
  assert.deepEqual(slot.list().map(entry => entry.id), ["files"])
  assert.equal(slot.get("media"), undefined)
  slot.register({ id: "media" })
  assert.deepEqual(slot.list().map(entry => entry.id), ["files", "media"])
})

test("slots keep separate entries", () => {
  const one = createSlot<{ id: string }>("one")
  const two = createSlot<{ id: string }>("two")
  one.register({ id: "files" })
  assert.deepEqual(two.list(), [])
})

test("a slot tells its listeners when an entry is added or removed, and not after they stop", () => {
  const slot = createSlot<{ id: string }>("test.slot")
  let calls = 0
  const stop = slot.subscribe(() => { calls++ })
  const empty = slot.list()
  assert.equal(slot.list(), empty, "the list is the same array until the slot changes")
  const remove = slot.register({ id: "files" })
  assert.equal(calls, 1)
  assert.notEqual(slot.list(), empty)
  remove()
  assert.equal(calls, 2)
  remove()
  assert.equal(calls, 2, "removing twice changes nothing")
  stop()
  slot.register({ id: "media" })
  assert.equal(calls, 2)
})

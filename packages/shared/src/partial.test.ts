import test from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import { partialUpdate } from "./partial.js"

const Bot = z.object({
  name: z.string().min(1),
  prompt: z.string().default(""),
  enabled: z.boolean().default(true),
}).strict()

test("a partial update leaves out keys the caller left out, even ones with defaults", () => {
  assert.deepEqual(partialUpdate(Bot).parse({ name: "Reviewer" }), { name: "Reviewer" })
  assert.deepEqual(partialUpdate(Bot).parse({}), {})
})

test("a partial update still validates the keys it is given and keeps the object strict", () => {
  assert.deepEqual(partialUpdate(Bot).parse({ prompt: "Review code", enabled: false }), { prompt: "Review code", enabled: false })
  assert.equal(partialUpdate(Bot).safeParse({ name: "" }).success, false)
  assert.equal(partialUpdate(Bot).safeParse({ unknown: 1 }).success, false)
})

test("a partial update over named keys keeps the other keys required", () => {
  const schema = partialUpdate(Bot, ["prompt"])
  assert.deepEqual(schema.parse({ name: "Reviewer" }), { name: "Reviewer", enabled: true })
  assert.equal(schema.safeParse({}).success, false)
})

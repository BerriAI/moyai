import assert from "node:assert/strict"
import { it } from "node:test"
import { DeltaRedactor } from "./delta-redactor.js"

const secret = "sk-4f9a1c7e2b"

function stream(secrets: string[], chunks: string[]) {
  const redactor = new DeltaRedactor(secrets)
  const sent = chunks.map(chunk => redactor.push(chunk))
  return { sent, text: sent.join("") + redactor.flush() }
}

it("streams ordinary text without holding any of it back", () => {
  assert.deepEqual(stream([secret], ["Hello ", "world", "."]).sent, ["Hello ", "world", "."])
})

it("redacts a secret however it is split across deltas", () => {
  const raw = `The key is ${secret}, keep it safe.`
  for (let size = 1; size <= raw.length; size++) {
    const chunks = raw.match(new RegExp(`[^]{1,${size}}`, "g"))!
    const { sent, text } = stream([secret], chunks)
    assert.equal(text, "The key is [REDACTED], keep it safe.", `chunk size ${size}`)
    // No prefix of the stream so far may show the secret or a cut-off piece of it.
    assert.ok(!sent.join("").includes(secret.slice(0, 4)), `chunk size ${size}`)
  }
})

it("releases text that only looked like the start of a secret", () => {
  const redactor = new DeltaRedactor([secret])
  assert.equal(redactor.push("Use sk-4f"), "Use ")
  assert.equal(redactor.push("oo instead"), "sk-4foo instead")
  assert.equal(redactor.flush(), "")
})

it("does not cut through one secret while holding the start of another", () => {
  // "cd" could start the second secret, but it is also the end of the first.
  const { sent, text } = stream(["abcd", "cdxyz"], ["abcd", " done"])
  assert.equal(text, "[REDACTED] done")
  assert.ok(!sent.join("").includes("ab"))
})

it("redacts a secret that is registered after the stream started", () => {
  const secrets: string[] = []
  const redactor = new DeltaRedactor(secrets)
  assert.equal(redactor.push("before "), "before ")
  secrets.push(secret)
  assert.equal(redactor.push(secret.slice(0, 5)) + redactor.push(secret.slice(5)) + redactor.flush(), "[REDACTED]")
})

it("flushes a held tail when the segment ends", () => {
  const redactor = new DeltaRedactor([secret])
  assert.equal(redactor.push("ends with sk-"), "ends with ")
  assert.equal(redactor.flush(), "sk-")
  assert.equal(redactor.flush(), "")
})

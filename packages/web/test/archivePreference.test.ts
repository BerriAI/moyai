import assert from "node:assert/strict"
import test from "node:test"

function fakeEnvironment(options: { failWrites: boolean }) {
  const stored = new Map<string, string>()
  const globals = globalThis as Record<string, unknown>
  globals.window = { dispatchEvent() {}, addEventListener() {}, removeEventListener() {} }
  globals.localStorage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem(key: string, value: string) {
      if (options.failWrites) throw new Error("quota exceeded")
      stored.set(key, value)
    },
  }
  return () => { delete globals.window; delete globals.localStorage }
}

test("a choice that storage rejects survives idle rereads instead of reverting to the default", async () => {
  const options = { failWrites: true }
  const restore = fakeEnvironment(options)
  try {
    const { archiveAfterDays, setArchiveAfterDays } = await import("../src/archivePreference")
    assert.equal(archiveAfterDays(), 2) // The default, since nothing is stored.
    setArchiveAfterDays(0) // "Never", but localStorage refuses the write.
    // With no subscribers an idle read rereads storage, which must not clobber the unpersisted choice.
    assert.equal(archiveAfterDays(), 0)
    // Once a write lands, storage becomes the source of truth again.
    options.failWrites = false
    setArchiveAfterDays(7)
    assert.equal(archiveAfterDays(), 7)
  } finally { restore() }
})

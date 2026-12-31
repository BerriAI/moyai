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
  return { stored, restore() { delete globals.window; delete globals.localStorage } }
}

test("a choice made by hand holds until the session is active again, and survives storage refusing it", async () => {
  const options = { failWrites: false }
  const { stored, restore } = fakeEnvironment(options)
  try {
    const { archiveChoice, archivedSessionsVersion, setSessionsArchived } = await import("../src/archivedSessions")
    const now = Date.parse("2026-11-22T12:00:00Z")
    const quiet = { id: "quiet", lastActiveAt: "2026-11-22T11:00:00Z" }
    assert.equal(archiveChoice(quiet), undefined)
    const before = archivedSessionsVersion()
    setSessionsArchived([quiet], true, now)
    assert.equal(archiveChoice(quiet), true)
    assert.notEqual(archivedSessionsVersion(), before)
    assert.match(stored.get("moyai-archived-sessions")!, /"quiet"/)
    // Activity after the choice makes it stale: the session is judged by the usual rules again.
    assert.equal(archiveChoice({ ...quiet, lastActiveAt: "2026-11-22T12:00:01Z" }), undefined)
    // Taking it back out is a choice too, so the auto-archive window does not file it again at once.
    setSessionsArchived([quiet], false, now)
    assert.equal(archiveChoice(quiet), false)
    // A browser clock behind the server's still files a session that was active "after" the click.
    const ahead = { id: "ahead", lastActiveAt: "2026-11-22T12:05:00Z" }
    setSessionsArchived([ahead], true, now)
    assert.equal(archiveChoice(ahead), true)
    // With no subscribers an idle read rereads storage, which must not clobber a choice storage refused.
    options.failWrites = true
    setSessionsArchived([{ id: "unsaved", lastActiveAt: quiet.lastActiveAt }], true, now)
    assert.equal(archiveChoice({ id: "unsaved", lastActiveAt: quiet.lastActiveAt }), true)
    // Anything else under the key reads as no choices instead of breaking the list.
    options.failWrites = false
    setSessionsArchived([], true, now)
    stored.set("moyai-archived-sessions", "[1,2]")
    assert.equal(archiveChoice(quiet), undefined)
  } finally { restore() }
})

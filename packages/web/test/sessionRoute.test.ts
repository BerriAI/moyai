import assert from "node:assert/strict"
import test from "node:test"
import {
  buildSessionUrl,
  clearSlackReturn,
  consumePendingSessionId,
  parseSessionId,
  readSlackReturn,
  savePendingSessionId,
  sessionPath,
} from "../src/sessionRoute"

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value) },
    removeItem: (key: string) => { map.delete(key) },
  }
}

test("sessionPath formats new session and encoded session URLs", () => {
  assert.equal(sessionPath(null), "/")
  assert.equal(sessionPath("sess-78af2c3c-fbbe-44ae-b31f-23b8bc2a91f6"), "/sessions/sess-78af2c3c-fbbe-44ae-b31f-23b8bc2a91f6")
  assert.equal(sessionPath("sess/with space"), "/sessions/sess%2Fwith%20space")
})

test("parseSessionId extracts session IDs from deep links and ignores other paths", () => {
  assert.equal(parseSessionId("/"), null)
  assert.equal(parseSessionId("/sessions"), null)
  assert.equal(parseSessionId("/sessions/"), null)
  assert.equal(parseSessionId("/sessions/sess-123/extra"), null)
  assert.equal(parseSessionId("/settings"), null)
  assert.equal(parseSessionId("/sessions/sess-78af2c3c-fbbe-44ae-b31f-23b8bc2a91f6"), "sess-78af2c3c-fbbe-44ae-b31f-23b8bc2a91f6")
  assert.equal(parseSessionId("/sessions/sess-123/"), "sess-123")
  assert.equal(parseSessionId("/sessions/sess%2Fwith%20space"), "sess/with space")
  assert.equal(parseSessionId("/sessions/%E0%A4%A"), null)
  assert.equal(parseSessionId("/sessions/%20%20"), null)
})

test("buildSessionUrl updates pathname without duplicating identical URLs", () => {
  assert.equal(buildSessionUrl("https://moyai.example.com/", null), null)
  assert.equal(buildSessionUrl("https://moyai.example.com/", "sess-123"), "/sessions/sess-123")
  assert.equal(buildSessionUrl("https://moyai.example.com/sessions/sess-123", "sess-123"), null)
  assert.equal(buildSessionUrl("https://moyai.example.com/sessions/sess-123/", "sess-123"), "/sessions/sess-123")
  assert.equal(buildSessionUrl("https://moyai.example.com/sessions/sess-123", "sess-456"), "/sessions/sess-456")
  assert.equal(buildSessionUrl("https://moyai.example.com/sessions/sess-123", null), "/")
  assert.equal(buildSessionUrl("https://moyai.example.com/sessions/sess-123?tab=1#top", "sess-456"), "/sessions/sess-456?tab=1#top")
})

test("savePendingSessionId and consumePendingSessionId preserve deep links across SSO redirects", () => {
  const storage = memoryStorage()
  savePendingSessionId("/sessions/sess-abc", storage)
  assert.equal(consumePendingSessionId("/", storage), "sess-abc")
  assert.equal(consumePendingSessionId("/", storage), null)

  savePendingSessionId("/sessions/sess-abc", storage)
  assert.equal(consumePendingSessionId("/sessions/sess-other", storage), null)
  assert.equal(consumePendingSessionId("/", storage), null)

  savePendingSessionId("/sessions/sess-abc", storage)
  savePendingSessionId("/", storage)
  assert.equal(consumePendingSessionId("/", storage), null)
})

test("a Slack link stays in the tab through reloads and failed sign-ins until its page clears it", () => {
  const storage = memoryStorage()
  const signIn = { signIn: true, token: "sealed-token" }
  assert.deepEqual(readSlackReturn("slack_sign_in=sealed-token", storage), signIn)
  // Every later load of the tab still has it: a reload, a failed attempt, the retry.
  for (let load = 0; load < 3; load++) assert.deepEqual(readSlackReturn("", storage), signIn)
  assert.deepEqual(readSlackReturn("slack_profile_link=payload.signature", storage), { signIn: false, token: "payload.signature" })
  assert.deepEqual(readSlackReturn("unrelated=1", storage), { signIn: false, token: "payload.signature" })
  clearSlackReturn(storage)
  assert.equal(readSlackReturn("", storage), null)
  const blocked = () => { throw new Error("Storage is blocked") }
  for (const none of [null, { getItem: blocked, setItem: blocked, removeItem: blocked }]) {
    assert.deepEqual(readSlackReturn("slack_sign_in=sealed-token", none), signIn)
    assert.equal(readSlackReturn("", none), null)
    clearSlackReturn(none)
  }
})

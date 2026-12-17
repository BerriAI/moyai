import assert from "node:assert/strict"
import test from "node:test"
import {
  buildSessionUrl,
  buildTabUrl,
  consumePendingSessionId,
  parseSessionId,
  parseTab,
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

test("parseTab restores the tab from the pathname and defaults to sessions", () => {
  assert.equal(parseTab("/"), "sessions")
  assert.equal(parseTab("/sessions/sess-123"), "sessions")
  assert.equal(parseTab("/skills"), "skills")
  assert.equal(parseTab("/skills/"), "skills")
  assert.equal(parseTab("/bots"), "bots")
  assert.equal(parseTab("/automations"), "automations")
  assert.equal(parseTab("/integrations"), "integrations")
  assert.equal(parseTab("/settings"), "settings")
  assert.equal(parseTab("/skills/extra"), "sessions")
  assert.equal(parseTab("/unknown"), "sessions")
})

test("buildTabUrl targets the tab path and keeps the active session for the sessions tab", () => {
  assert.equal(buildTabUrl("https://moyai.example.com/", "skills", null), "/skills")
  assert.equal(buildTabUrl("https://moyai.example.com/skills", "skills", null), null)
  assert.equal(buildTabUrl("https://moyai.example.com/sessions/sess-123", "settings", "sess-123"), "/settings")
  assert.equal(buildTabUrl("https://moyai.example.com/skills", "sessions", "sess-123"), "/sessions/sess-123")
  assert.equal(buildTabUrl("https://moyai.example.com/skills", "sessions", null), "/")
  assert.equal(buildTabUrl("https://moyai.example.com/sessions/sess-123", "sessions", "sess-123"), null)
  assert.equal(buildTabUrl("https://moyai.example.com/skills?q=1#top", "bots", null), "/bots?q=1#top")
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

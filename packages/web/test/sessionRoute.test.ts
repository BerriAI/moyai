import assert from "node:assert/strict"
import test from "node:test"
import { buildSessionUrl, parseSessionId, sessionPath } from "../src/sessionRoute"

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

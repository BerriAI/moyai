import assert from "node:assert/strict"
import { test } from "node:test"
import { reviewSlackManifest } from "./slack.js"

test("manifest review keeps app-specific features, scopes, events and URLs", () => {
  const existing = {
    display_information: { name: "Team helper", description: "My app" },
    features: { bot_user: { display_name: "Helper", always_online: false }, shortcuts: [{ name: "Run" }] },
    settings: { event_subscriptions: { request_url: "https://example.test/events", bot_events: ["file_shared", "app_mention"] } },
    oauth_config: { scopes: { bot: ["files:read", "chat:write"], user: ["search:read"] } },
  }
  const { switchesDelivery, updated } = reviewSlackManifest(existing)
  assert.equal(switchesDelivery, true)
  assert.deepEqual(updated.features.bot_user, existing.features.bot_user)
  assert.deepEqual(updated.features.shortcuts, existing.features.shortcuts)
  assert.deepEqual(updated.oauth_config.scopes.user, ["search:read"])
  assert.deepEqual(updated.oauth_config.scopes.bot, ["files:read", "chat:write", "app_mentions:read", "im:history"])
  assert.deepEqual(updated.settings.event_subscriptions, { request_url: "https://example.test/events", bot_events: ["file_shared", "app_mention", "message.im"] })
  assert.equal(updated.settings.socket_mode_enabled, true)
  assert.equal(updated.features.app_home.messages_tab_read_only_enabled, false)
  assert.deepEqual(existing.oauth_config.scopes.bot, ["files:read", "chat:write"])
  const recheck = reviewSlackManifest(updated)
  assert.equal(recheck.switchesDelivery, false)
  assert.ok(recheck.checks.every(check => check.ok))
  assert.deepEqual(recheck.updated, updated)
})

test("new apps get the same requirements and malformed sections cannot overwrite an existing configuration", () => {
  const app = { display_information: { name: "Moyai" } }
  const { updated } = reviewSlackManifest(app)
  assert.ok(reviewSlackManifest(updated).checks.every(check => check.ok))
  assert.throws(() => reviewSlackManifest({}), /display_information/)
  assert.throws(() => reviewSlackManifest({ ...app, oauth_config: { scopes: { bot: "chat:write" } } }), /oauth_config.scopes.bot/)
})

import assert from "node:assert/strict"
import { test } from "node:test"
import { reviewSlackManifest } from "./slack.js"

const urls = {
  eventsUrl: "https://moyai.example.test/hooks/slack/events",
  redirectUrl: "https://moyai.example.test/api/admin/integrations/slack/oauth/callback",
}

test("manifest review keeps app-specific features, scopes, events and configures OAuth + Events API", () => {
  const existing = {
    display_information: { name: "Team helper", description: "My app" },
    features: { bot_user: { display_name: "Helper", always_online: false }, shortcuts: [{ name: "Run" }] },
    settings: { socket_mode_enabled: true, event_subscriptions: { request_url: "https://example.test/events", bot_events: ["file_shared", "app_mention"] } },
    oauth_config: { scopes: { bot: ["files:read", "chat:write"], user: ["search:read"] } },
  }
  const { replacesEventsUrl, updated } = reviewSlackManifest(existing, urls)
  assert.equal(replacesEventsUrl, true)
  assert.deepEqual(updated.features.bot_user, existing.features.bot_user)
  assert.deepEqual(updated.features.shortcuts, existing.features.shortcuts)
  assert.deepEqual(updated.oauth_config.scopes.user, ["search:read"])
  assert.deepEqual(updated.oauth_config.scopes.bot, ["files:read", "chat:write", "app_mentions:read", "im:history", "channels:history", "groups:history", "reactions:write"])
  assert.deepEqual(updated.oauth_config.redirect_urls, [urls.redirectUrl])
  assert.deepEqual(updated.settings.event_subscriptions, {
    request_url: urls.eventsUrl,
    bot_events: ["file_shared", "app_mention", "message.im", "message.channels", "message.groups"],
  })
  assert.equal(updated.settings.socket_mode_enabled, false)
  assert.equal(updated.features.app_home.messages_tab_read_only_enabled, false)
  assert.deepEqual(existing.oauth_config.scopes.bot, ["files:read", "chat:write"])
  const recheck = reviewSlackManifest(updated, urls)
  assert.equal(recheck.replacesEventsUrl, false)
  assert.ok(recheck.checks.every(check => check.ok))
  assert.deepEqual(recheck.updated, updated)
})

test("new apps get the same OAuth + Events API requirements and malformed sections are rejected", () => {
  const app = { display_information: { name: "Moyai" } }
  const { updated } = reviewSlackManifest(app, urls)
  assert.equal(updated.settings.socket_mode_enabled, false)
  assert.equal(updated.settings.event_subscriptions.request_url, urls.eventsUrl)
  assert.deepEqual(updated.oauth_config.redirect_urls, [urls.redirectUrl])
  assert.ok(reviewSlackManifest(updated, urls).checks.every(check => check.ok))
  assert.throws(() => reviewSlackManifest({}), /display_information/)
  assert.throws(() => reviewSlackManifest({ ...app, oauth_config: { scopes: { bot: "chat:write" } } }), /oauth_config.scopes.bot/)
})

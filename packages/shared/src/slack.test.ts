import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import {
  SLACK_COMMAND_KEYWORDS, SLACK_COMMANDS_SUMMARY, reviewSlackManifest, slackCredentialFormState,
  slackMessageUrl, sessionTitle, slackThreadUrl, slackVisibleText,
  slackInstallScopes, slackManagerScopes, slackBotEvents, slackManagedBotScopes, slackManagedBotEvents,
} from "./slack.js"

const urls = {
  eventsUrl: "https://moyai.example.test/hooks/slack/events",
  interactiveUrl: "https://moyai.example.test/hooks/slack/interactive",
  redirectUrl: "https://moyai.example.test/api/admin/integrations/slack/oauth/callback",
}
const botRedirectUrl = "https://moyai.example.test/api/integrations/slack/bots/callback"

test("Slack setup docs list exactly the configured scopes and subscriptions", () => {
  const docs = readFileSync(new URL("../../../docs/connect-slack.md", import.meta.url), "utf8")
  for (const [heading, entries] of Object.entries({
    "Workspace bot scopes": slackInstallScopes,
    "Workspace manager user scopes": slackManagerScopes,
    "Managed bot scopes": slackManagedBotScopes,
    "Workspace bot events": slackBotEvents,
    "Managed bot events": slackManagedBotEvents,
  })) {
    const section = docs.split(`### ${heading}\n`)[1]?.split("\n### ")[0] ?? ""
    const names = [...section.matchAll(/^- `([^`]+)` — \S/gm)].map(match => match[1]).sort()
    assert.deepEqual(names, [...entries].sort(), heading)
  }
})

test("the Slack credential form requires both secrets for a new app", () => {
  assert.deepEqual(slackCredentialFormState({ clientSecretSet: false, signingSecretSet: false, deploymentCredentials: false }), {
    editing: false,
    clientId: { defaultValue: "", readOnly: false },
    clientSecret: { required: true, placeholder: undefined },
    signingSecret: { required: true, placeholder: undefined },
  })
})

test("the Slack credential form prefills a read-only deployment client ID without populating secrets", () => {
  const saved = { required: false, placeholder: "Saved, leave blank to keep" }
  assert.deepEqual(slackCredentialFormState({
    clientId: "deployment-app", clientSecretSet: true, signingSecretSet: true, deploymentCredentials: true,
  }), {
    editing: true,
    clientId: { defaultValue: "deployment-app", readOnly: true },
    clientSecret: saved,
    signingSecret: saved,
  })
})

test("the Slack credential form leaves each already-saved secret optional independently", () => {
  const fields = slackCredentialFormState({
    clientId: "saved-app", clientSecretSet: true, signingSecretSet: false, deploymentCredentials: false,
  })
  assert.deepEqual(fields, {
    editing: true,
    clientId: { defaultValue: "saved-app", readOnly: false },
    clientSecret: { required: false, placeholder: "Saved, leave blank to keep" },
    signingSecret: { required: true, placeholder: undefined },
  })
})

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
  assert.deepEqual(updated.oauth_config.scopes.user, ["search:read", "app_configurations:write", "managed_apps:install", "app_configurations:read"])
  assert.deepEqual(updated.oauth_config.scopes.bot, ["files:read", "chat:write", "app_mentions:read", "im:history", "channels:history", "groups:history", "users:read", "channels:read", "groups:read", "files:write", "reactions:write", "chat:write.customize"])
  assert.deepEqual(updated.oauth_config.redirect_urls, [urls.redirectUrl, botRedirectUrl])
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
  assert.equal(updated.settings.interactivity.message_menu_options_url, urls.interactiveUrl)
  assert.equal(updated.settings.event_subscriptions.request_url, urls.eventsUrl)
  assert.deepEqual(updated.oauth_config.redirect_urls, [urls.redirectUrl, botRedirectUrl])
  assert.deepEqual(updated.oauth_config.scopes.user, ["app_configurations:write", "managed_apps:install", "app_configurations:read"])
  assert.ok(reviewSlackManifest(updated, urls).checks.every(check => check.ok))
  assert.throws(() => reviewSlackManifest({}), /display_information/)
  assert.throws(() => reviewSlackManifest({ ...app, oauth_config: { scopes: { bot: "chat:write" } } }), /oauth_config.scopes.bot/)
})

test("manifest review flags missing or mismatched Options Load URLs even when the Request URL is correct", () => {
  const app = { display_information: { name: "Moyai" } }
  for (const optionsUrl of [undefined, "https://example.test/other", urls.interactiveUrl]) {
    const input = {
      ...app,
      settings: { interactivity: {
        is_enabled: true,
        request_url: urls.interactiveUrl,
        message_menu_options_url: optionsUrl,
      } },
    }
    const { checks, updated } = reviewSlackManifest(input, urls)
    assert.deepEqual(checks.filter(check => ["Interactivity URL", "Options Load URL"].includes(check.label)), [
      { label: "Interactivity URL", ok: true },
      { label: "Options Load URL", ok: optionsUrl === urls.interactiveUrl },
    ])
    assert.equal(updated.settings.interactivity.message_menu_options_url, urls.interactiveUrl)
  }
})

test("Slack permalinks identify the thread only for replies with a known root", () => {
  assert.equal(slackMessageUrl("C1", "10.1"), "https://slack.com/archives/C1/p101")
  assert.equal(slackMessageUrl("C1", "10.1", "10.1"), slackMessageUrl("C1", "10.1"))
  assert.equal(slackMessageUrl("C1", "10.2", "10.1"), "https://slack.com/archives/C1/p102?thread_ts=10.1&cid=C1")
})

test("unfinished Slack markup cannot absorb the next link or channel", () => {
  const text = "<https://example.org/start <https://example.org/next|R&amp;D> <#C1|open <#C2|release>"
  assert.equal(slackVisibleText(text), "<https://example.org/start R&D <#C1|open #release")
})

test("Slack mentions use known display names and fall back to the raw user ID", () => {
  assert.equal(slackVisibleText("<@U1> ask <@U9> and <@U7>", "U1", { U9: "Riley" }), "@Moyai ask @Riley and @U7")
  assert.equal(slackVisibleText("ping <@U9>"), "ping @U9")
})

test("Slack command summary documents every supported command keyword", () => {
  for (const keyword of SLACK_COMMAND_KEYWORDS) {
    assert.ok(SLACK_COMMANDS_SUMMARY.includes(`!${keyword}`), `missing !${keyword} in SLACK_COMMANDS_SUMMARY`)
  }
  assert.match(SLACK_COMMANDS_SUMMARY, /@Moyai/)
  assert.match(SLACK_COMMANDS_SUMMARY, /plain English/)
  assert.match(SLACK_COMMANDS_SUMMARY, /`link` or `unlink`/)
})

test("Slack session titles name known mentions and otherwise match the sidebar cleanup", () => {
  const session = { title: "Slack · <@U0BOT> why is <@U0KRRISH> help debug" }
  const page = { botUserId: "U0BOT", users: { U0BOT: "Moyai", U0KRRISH: "Krrish" } }
  assert.equal(sessionTitle(session, true, page), "why is @Krrish help debug")
  assert.equal(sessionTitle(session, true), "why is help debug")
  assert.equal(sessionTitle({ title: "<!subteam^S1|@eng> see <https://cut.dev/lo" }, true, page), "@eng see cut.dev")
  assert.equal(sessionTitle({ title: "*Dana* [9:05 AM] <@U0KRRISH> fix it" }, true, page), "@Krrish fix it")
  assert.equal(sessionTitle({ title: "<@U0KRRISH> raw", titleEdited: true }, true, page), "<@U0KRRISH> raw")
  assert.equal(sessionTitle({ title: "Slack · ask <@U0KRR" }, true), "ask")
  assert.equal(sessionTitle({ title: "Slack · compare a <@ b" }, true), "compare a <@ b")
  assert.equal(sessionTitle({ title: "Slack · <@U0BOT>" }, true, page), "Untitled session")
  assert.equal(sessionTitle({ title: "hi", lastUserMessage: { at: "", text: "fix the build" } }, true), "fix the build")
  assert.equal(sessionTitle({ title: "hi", lastUserMessage: { at: "", text: "ask @U0KRRISH and @U9" } }, true, page), "ask @Krrish and @U9")
  assert.equal(slackThreadUrl({ channel: "C1", threadTs: "1.2" }), "https://slack.com/archives/C1/p12")
  assert.equal(slackThreadUrl({ channel: "D1" }), "https://slack.com/archives/D1")
})

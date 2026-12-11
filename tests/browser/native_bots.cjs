// Supplementary UI races with synthetic APIs. Actual-app proof is recorded separately.
const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const fs = require("node:fs/promises"), path = require("node:path");
const { settingsFixture } = require("../fixtures/settings.cjs");
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); await fixture?.close(); });

async function open(t, route = "bots/bot-one/general", width = 1440, theme = "dark") {
  fixture.reset();
  const state = {
    secrets: [], secretsAvailable: true, secretWrites: [],
    automations: [], automationWrites: [], automationStatus: 200, autoApprove: false, policyWrites: [],
    usage: { limit_usd: "5", state: "available", limit_supported: true, start_at: "2026-11-01T00:00:00Z", resets_at: "2026-12-01T00:00:00Z",
      timezone: "UTC", currency: "USD", total: { requests: 12, priced_requests: 11, cost_usd_exact: "1.250000001", pricing_status: "partial" },
      in_flight_requests: 1, unsettled_requests: 0, daily: [], models: [], },
    status: 200, writes: [], messageWrites: [], instructions: "Ask before publishing.",
    models: { coordinator_model: "test", child_model: null, available_models: ["test", "coordinator", "child"] },
    work: { items: [
      { session_id: "root-chat", title: "Release helper", role: "coordinator", status: "idle", created_at: "2026-11-28T12:00:00Z", updated_at: "2026-11-30T12:00:00Z" },
      { session_id: "child-chat", title: "Choose release color", role: "child", status: "waiting", created_at: "2026-11-29T12:00:00Z", updated_at: "2026-11-30T12:00:00Z" },
    ], next_cursor: null },
    memoryScope: "a".repeat(64),
    memoryPolicy: "bot",
    history: { items: [
      { session_id: "new-chat", title: "Release helper", created_at: "2026-11-30T12:00:00Z", current: true },
      { session_id: "old-chat", title: "Release helper", created_at: "2026-11-28T12:00:00Z", current: false },
    ], next_cursor: null },
    memories: {
      "MEMORY.md": { content: "Release notes belong to the bot.", version: "1", truncated: false },
      "projects/release.md": { content: "Run the release checks before publishing.", version: "2", truncated: false },
    },
    grants: [], connectionWrites: [], givenReads: 0,
    slack: { configured: false, connected: false, app_id: null, team_id: null, team_name: null, bot_user_id: null,
      selected_channels: [], setup_available: true, sender_policy: "people_with_access",
      organization_policy_available: true, provisioning: "manifest_oauth" },
    channelPages: { "": { items: [
      { id: "CPUBLIC01", name: "releases", private: false, joined: false, selected: false },
      { id: "GPRIVATE1", name: "private-review", private: true, joined: false, selected: false },
    ], next_cursor: "page-two" }, "page-two": { items: [
      { id: "CSECOND01", name: "engineering", private: false, joined: true, selected: false },
    ], next_cursor: null } },
    bot: {
      id: "bot-one", owner_id: "viewer", name: "Release helper", description: "Follow releases.", avatar: "moyai",
      state: "active", revision: 1, shared: false, can_archive: true, can_manage_usage: true, can_delete: true,
      permissions: { can_use: true, can_configure: true, can_share: true },
      created_at: "2026-11-28T20:00:00Z", updated_at: "2026-11-28T20:00:00Z",
    },
  };
  const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
  state.overview = { items: state.work.items.map((item, index) => ({
    ...item, bot_id: index ? "bot-two" : "bot-one", bot_name: index ? "QA helper" : "Release helper", bot_avatar: "moyai",
  })), next_cursor: null };
  state.overviewRequests = [];
  t.after(() => page.close());
  await page.addInitScript(value => localStorage.setItem("moyai-appearance", value), theme);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route(/\/api\/bot-templates(?:\?|$)/, request => request.fulfill({ json: { items: [], next_before: null } }));
  await page.route(/\/api\/bot-connections\/given$/, request => {
    state.givenReads++; return request.fulfill({ json: state.grants.filter(item => item.status !== "revoked") });
  });
  await page.route(/\/api\/bot-work(?:\?|$)/, async request => {
    const url = new URL(request.request().url());
    state.overviewRequests.push(Object.fromEntries(url.searchParams));
    if (state.overviewError) return request.fulfill({ status: state.overviewError, json: { detail: "Work access unavailable." } });
    const result = structuredClone(url.searchParams.get("before") ? state.olderOverview : state.overview);
    const view = url.searchParams.get("view"), search = (url.searchParams.get("search") ?? "").toLowerCase();
    result.items = result.items.filter(item => (view === "waiting" ? item.status === "waiting"
      : view === "active" ? ["queued", "starting", "running", "saving", "stopping"].includes(item.status)
      : view === "inactive" ? ["idle", "failed", "stopped"].includes(item.status) : true)
      && `${item.bot_name} ${item.title}`.toLowerCase().includes(search));
    if (state.overviewGate) await state.overviewGate;
    return request.fulfill({ json: result });
  });
  await page.route(/\/api\/product\/automations/, async request => {
    const url = new URL(request.request().url()), method = request.request().method();
    const json = (data, status = state.automationStatus) => request.fulfill({ status, json: data });
    if (state.automationStatus !== 200) return json({ detail: "Automation access unavailable." });
    const identity = url.pathname.split("/")[4], row = state.automations.find(row => row.id === identity);
    if (method === "GET") {
      if (url.pathname.endsWith("/preview")) {
        const result = structuredClone(row);
        if (state.automationGate) await state.automationGate;
        return json(result);
      }
      if (url.pathname.endsWith("/history")) return json({ history: [], next_cursor: null, untrusted_reference: true });
      assert.equal(url.searchParams.get("bot_id"), state.bot.id);
      return json({ automations: state.automations.map(row => ({ ...row, name: row.definition.name, triggers: row.definition.triggers, owned: true, visibility: "private" })), next_offset: null, capabilities: { create: true, read: true }, source: "canonical_product", migration: "opt_in", event_choices: {} });
    }
    const body = request.request().postDataJSON();
    state.automationWrites.push({ method, path: url.pathname, body });
    if (state.automationWriteError) return json({ detail: "The automation changed. Refresh it before saving." }, state.automationWriteError);
    if (method === "POST" && !identity) {
      state.automations.push(automationPreview(body.definition));
      return json({ id: "schedule-one", revision: 1, outcome: "saved", legacy_paused: true, native_state: "paused", sync_state: "pending", previous_harness: null });
    }
    assert.equal(body.revision, row.revision);
    row.revision += 1;
    if (method === "PUT") { row.definition = body.definition; row.native.state = "paused"; }
    else row.native.state = url.pathname.endsWith("/enable") ? "active" : url.pathname.endsWith("/retire") ? "deleted" : "paused";
    return json({ id: row.id, revision: row.revision, outcome: "saved", legacy_paused: true, native_state: row.native.state, sync_state: "ready", previous_harness: null });
  });
  await page.route(/\/api\/bots(?:\/|$|\?)/, async request => {
    const url = new URL(request.request().url()), method = request.request().method();
    const json = (data, status = state.status) => request.fulfill({ status, json: data });
    if (state.status !== 200) return json({ detail: state.status === 403 ? "Access removed." : "Temporarily unavailable." });
    if (url.pathname === "/api/bots" && method === "POST") {
      const body = request.request().postDataJSON();
      state.writes.push(body);
      if (state.createGate) await state.createGate;
      if (state.createError) return json({ detail: "Creation unavailable. Try again." }, state.createError);
      state.instructions = body.instructions;
      state.bot = { ...state.bot, name: body.name, description: body.description, avatar: body.avatar };
      return json({ bot: state.bot, instructions: state.instructions, creator_name: "Alex Example" });
    }
    if (url.pathname.endsWith("/messages")) {
      state.messageWrites.push({ path: url.pathname, body: request.request().postDataJSON() });
      if (state.messageGate) await state.messageGate;
      if (state.messageError) return json({ detail: "Message could not be confirmed." }, state.messageError);
      return json({ id: "template-turn", session_id: "template-session", status: "queued" }, 202);
    }
    if (url.pathname.endsWith("/conversation")) return json({ detail: "Conversation unavailable in this fixture." }, 503);
    if (url.pathname.includes("/secrets")) {
      if (!state.bot.permissions.can_configure) return json({ detail: "Configure access required." }, 403);
      if (method === "GET") return json({ bot_id: state.bot.id, revision: state.bot.revision, available: state.secretsAvailable, items: state.secrets });
      const body = request.request().postDataJSON();
      state.secretWrites.push({ body, path: url.pathname });
      if (body.bot_revision !== state.bot.revision) return json({ detail: "This bot changed. Reload before saving." }, 409);
      state.bot.revision += 1;
      if (url.pathname.endsWith("/remove")) { state.secrets = []; return json({ removed: true }); }
      const identity = url.pathname.split("/")[5];
      if (method === "PUT") {
        const row = state.secrets.find(row => row.id === identity); row.revision += 1;
        return json(row);
      }
      const row = { id: "secret-one", key: body.key, revision: 1, created_at: "2026-11-30T12:00:00Z", status: "active" };
      state.secrets.push(row); return json(row);
    }
    if (url.pathname.includes("/usage")) {
      if (state.usageError) return json({ detail: "Financial access unavailable." }, state.usageError);
      if (method === "PUT") {
        const edit = request.request().postDataJSON(); state.writes.push(edit);
        if (edit.revision !== state.bot.revision) return json({ detail: "This bot changed. Refresh it before saving." }, 409);
        state.bot.revision += 1; state.usage.limit_usd = edit.limit_usd;
      }
      const value = structuredClone({ ...state.usage, bot_id: state.bot.id, revision: state.bot.revision });
      if (state.usageGate) await state.usageGate;
      return json(value);
    }
    if (url.pathname.endsWith("/work")) {
      if (state.workError) return json({ detail: "Work could not be loaded." }, state.workError);
      const view = url.searchParams.get("view");
      const result = structuredClone(url.searchParams.get("before") ? state.olderWork : state.work);
      result.items = result.items.filter(item => view === "waiting" ? item.status === "waiting"
        : view === "active" ? ["queued", "starting", "running", "saving", "stopping"].includes(item.status)
        : view === "inactive" ? ["idle", "failed", "stopped"].includes(item.status) : true);
      if (state.workGate) await state.workGate;
      return json(result);
    }
    if (url.pathname.endsWith("/history")) {
      const result = url.searchParams.get("before") ? state.olderHistory : state.history;
      if (state.historyGate) await state.historyGate;
      return json(result);
    }
    if (url.pathname.endsWith("/control")) {
      const edit = request.request().postDataJSON();
      state.writes.push(edit);
      if (edit.revision !== state.bot.revision) return json({ detail: "This bot changed. Refresh it before saving." }, 409);
      state.bot.revision += 1;
      return json(state.bot);
    }
    if (url.pathname === "/api/bots/bot-one/delete") {
      const edit = request.request().postDataJSON();
      state.writes.push(edit);
      if (edit.revision !== state.bot.revision) return json({ detail: "This bot changed. Refresh it before saving." }, 409);
      assert.equal(edit.confirm_name, state.bot.name);
      state.bot.state = "deleting";
      state.bot.permissions = { can_use: false, can_configure: false, can_share: false };
      state.bot.can_delete = false;
      return json({ bot_id: state.bot.id, state: "deleting" });
    }
    if (url.pathname.includes("/memory")) {
      if (!state.bot.permissions.can_use) return json({ detail: "You cannot use this bot." }, 403);
      if (url.pathname.endsWith("/delete")) {
        const edit = request.request().postDataJSON();
        state.writes.push(edit);
        if (!state.bot.permissions.can_configure) return json({ detail: "Configure access required." }, 403);
        if (edit.scope_id !== state.memoryScope || edit.version !== state.memories[edit.path]?.version) {
          return json({ detail: "This memory file changed. Refresh and review it before deleting." }, 409);
        }
        delete state.memories[edit.path];
        return json({ deleted: true, replayed: false });
      }
      if (url.pathname.endsWith("/file")) {
        if (state.memoryScope !== url.searchParams.get("scope_id")) return json({ detail: "Memory access changed. Refresh its files." }, 409);
        const name = url.searchParams.get("path"), file = state.memories[name];
        const result = file ? { ...file, scope_id: state.memoryScope, path: name } : { detail: "This memory file no longer exists." };
        if (state.memoryGate) await state.memoryGate;
        return json(result, file ? 200 : 404);
      }
      return json({
        scope_id: state.memoryScope, memory_scope: state.memoryPolicy, paths: Object.keys(state.memories).filter(name => name.startsWith(url.searchParams.get("prefix") || "")),
        truncated: false, can_delete: state.bot.permissions.can_configure,
      });
    }
    if (url.pathname.endsWith("/automation-policy")) {
      if (!state.bot.permissions.can_configure) return json({ detail: "Configure access required." }, 403);
      if (method === "PUT") {
        const edit = request.request().postDataJSON();
        state.policyWrites.push(edit);
        if (edit.revision !== state.bot.revision) return json({ detail: "This bot changed. Refresh it before saving." }, 409);
        state.autoApprove = edit.auto_approve;
        state.bot.revision += 1;
      }
      return json({ bot_id: state.bot.id, revision: state.bot.revision, auto_approve: state.autoApprove });
    }
    if (url.pathname.endsWith("/models")) {
      if (method === "PUT") {
        const edit = request.request().postDataJSON();
        state.writes.push(edit);
        if (edit.revision !== state.bot.revision) return json({ detail: "This bot changed. Refresh it before saving." }, 409);
        state.models = { ...state.models, coordinator_model: edit.coordinator_model, child_model: edit.child_model };
        state.bot.revision += 1;
      }
      return json({ ...state.models, bot_id: state.bot.id, revision: state.bot.revision });
    }
    if (url.pathname.includes("/teams")) {
      const named = state.teamsTenantUnnamed ? null : "22222222-2222-2222-2222-222222222222";
      if (method !== "GET") {
        const edit = request.request().postDataJSON();
        state.writes.push(edit);
        state.teamsApp = url.pathname.endsWith("/disconnect") ? null : { ...edit, tenant_id: named ?? edit.tenant_id };
        state.bot.revision += 1;
      }
      return json({ bot_id: state.bot.id, revision: state.bot.revision, can_configure: state.bot.owner_id === "viewer",
        setup_available: true, app_id: state.teamsApp?.app_id ?? null, tenant_id: named, app_tenant_id: state.teamsApp?.tenant_id ?? null,
        messaging_url: "https://moyai.example.test/hooks/bots/bot-one/teams" });
    }
    if (url.pathname.includes("/slack")) {
      const view = () => ({ ...state.slack, bot_id: state.bot.id, revision: state.bot.revision,
        can_authorize: state.bot.owner_id === "viewer", can_configure: state.bot.permissions.can_configure });
      if (url.pathname.endsWith("/setup")) return json({ manifest: "{}", create_url: "https://api.slack.com/apps?new_app=1", redirect_url: "https://moyai.example.test/oauth/bots/slack/callback", events_url: "https://moyai.example.test/hooks/bots/bot-one/slack" });
      if (url.pathname.endsWith("/channels") && method === "GET") {
        if (state.channelError) return json({ detail: "Slack channels could not be loaded. Try again." }, 502);
        if (state.channelGate) await state.channelGate;
        return json(state.channelPages[url.searchParams.get("cursor") || ""]);
      }
      if (method !== "GET") {
        const edit = request.request().postDataJSON();
        state.writes.push(edit);
        if (state.slackWriteError) return json({ detail: "Slack could not complete this request." }, 502);
        if (edit.revision !== state.bot.revision) return json({ detail: "This bot changed. Refresh it before saving." }, 409);
        if (url.pathname.endsWith("/oauth")) return json({ url: "https://slack.com/oauth/v2/authorize?client_id=123.456&state=example" });
        if (url.pathname.endsWith("/app")) state.slack = { ...state.slack, configured: true, app_id: edit.app_id };
        if (url.pathname.endsWith("/channels")) state.slack.selected_channels = edit.channel_ids;
        if (url.pathname.endsWith("/policy")) state.slack.sender_policy = edit.sender_policy;
        if (url.pathname.endsWith("/disconnect")) state.slack = { ...state.slack, connected: false, selected_channels: [], team_id: null, team_name: null, bot_user_id: null };
        state.bot.revision += 1;
      }
      return json(view());
    }
    if (url.pathname.endsWith("/revoke")) {
      const body = request.request().postDataJSON(), grant = state.grants.find(item => url.pathname.includes(item.id));
      state.connectionWrites.push({ path: url.pathname, body });
      if (body.revision !== grant.revision) return json({ detail: "Grant changed." }, 409);
      grant.status = "revoked"; grant.revision++;
      return json({ id: grant.id, revision: grant.revision });
    }
    if (/\/connections(?:\/personal)?$/.test(url.pathname)) {
      if (method === "POST") {
        const edit = request.request().postDataJSON();
        state.writes.push(edit);
        state.connectionWrites.push({ path: url.pathname, body: edit });
        if (edit.revision !== state.bot.revision) return json({ detail: "Bot changed." }, 409);
        state.bot.revision += 1;
        const grant = {
          id: "grant-one", bot_id: state.bot.id, bot_name: state.bot.name, connection_id: edit.connection_id, name: "Release repository", kind: "github",
          giver_id: "viewer", giver_name: "Alex Example", read_only: edit.read_only ?? true, require_approval: edit.require_approval ?? true,
          slack_allowed: edit.slack_allowed ?? false,
          allowed_tools: null, revision: 1, status: "available", can_revoke: true,
          created_at: state.bot.created_at, updated_at: state.bot.updated_at,
        };
        state.grants.push(grant);
        return json(grant);
      }
      return json({ bot_id: state.bot.id, revision: state.bot.revision, can_add: state.bot.permissions.can_configure,
        can_give_personal: state.canGivePersonal ?? state.bot.permissions.can_use, personal_connection_kinds: ["github", "slack"], items: state.grants });
    }
    if (method !== "GET") {
      state.writes.push(request.request().postDataJSON());
      const edit = state.writes.at(-1);
      if (edit.revision !== state.bot.revision) return json({ detail: "This bot changed. Refresh it before saving." }, 409);
      state.instructions = edit.instructions;
      state.bot = { ...state.bot, name: edit.name, description: edit.description, avatar: edit.avatar, revision: state.bot.revision + 1 };
    }
    if (url.pathname === "/api/bots") return json({ items: state.botChoices ?? [state.bot] });
    if (url.pathname.endsWith("/settings")) return json({ bot: state.bot, instructions: state.instructions, creator_name: "Alex Example" });
    if (["/access-requests", "/peer-access-requests", "/peer-requests"].some(suffix => url.pathname.endsWith(suffix))) return json({ items: [], next_cursor: null, total: 0 });
    if (url.pathname.endsWith("/peers")) return json({ bot_id: state.bot.id, revision: state.bot.revision, outgoing: [], incoming: [], choices: [], choices_truncated: false, can_add: false });
    if (url.pathname.endsWith("/access-request")) return json({ state: "not_requested", revision: 0 });
    if (url.pathname.endsWith("/sharing")) return json({ bot_id: state.bot.id, revision: state.bot.revision, exposure: ["Existing history is shared."], members: [] });
    return json(state.bot);
  });
  await page.goto(fixture.base + "/#" + route);
  const templateTitles = { "qa-engineer": "QA Engineer", "migration-engineer": "Migration Engineer", "data-analyst": "Data Analyst" };
  const title = route.startsWith("bots/templates") ? (route === "bots/templates" ? "Bot templates" : templateTitles[route.split("/")[2]] || "Template not found")
    : route.split("?")[0] === "bots/work" ? "Bot work" : route === "bots" ? "Bots" : route.endsWith("/secrets") ? "Secrets" : route.endsWith("/usage") ? "Usage & limits" : route.endsWith("/automations") ? "Automations" : route.endsWith("/work") ? "Work" : route.endsWith("/history") ? "Chat history" : route.endsWith("/memory") ? "Memory" : route.endsWith("/models") ? "Agent models" : route.endsWith("/slack") ? "Slack" : route.endsWith("/teams") ? "Microsoft Teams" : /\/(?:access|sharing)$/.test(route) ? "Sharing" : "General";
  await page.getByRole("heading", { name: title, exact: true }).waitFor();
  return { page, state };
}

async function refresh(page) {
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
}

test("existing-bot templates review, cancel and send an attributed chat message without changing settings", async t => {
  const { page, state } = await open(t, "bots/templates/qa-engineer");
  state.botChoices = [
    { ...state.bot, id: "shared-bot", name: "Shared QA", shared: true, permissions: { can_use: true, can_configure: false, can_share: false } },
    { ...state.bot, name: "Configure only", permissions: { can_use: false, can_configure: true, can_share: true } },
    { ...state.bot, id: "paused-bot", name: "Paused helper", state: "paused" },
    { ...state.bot, id: "archived-bot", name: "Archived helper", state: "archived" },
  ];
  const original = await page.getByRole("region", { name: "QA Engineer instructions" }).innerText();
  const trigger = page.getByRole("button", { name: "Add to an existing bot", exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Add QA Engineer to a bot" });
  assert.equal(await dialog.getByLabel("Instructions to send").inputValue(), original);
  assert.equal(await dialog.getByRole("button", { name: "Send to bot" }).isEnabled(), false);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.textContent === "Add to an existing bot");
  assert.equal(state.messageWrites.length, 0);
  await trigger.click();
  await dialog.getByRole("combobox", { name: "Bot", exact: true }).click();
  assert.deepEqual(await page.getByRole("option").allTextContents(), ["Shared QA · Shared"]);
  await page.getByRole("option", { name: "Shared QA · Shared" }).click();
  await dialog.getByLabel("Instructions to send").fill(original + "\nOnly inspect the release branch.");
  await dialog.getByRole("button", { name: "Send to bot" }).click();
  await page.waitForURL(/#template-session$/);
  assert.equal(state.messageWrites.length, 1);
  assert.equal(state.messageWrites[0].path, "/api/bots/shared-bot/messages");
  assert.equal(state.messageWrites[0].body.prompt, original + "\nOnly inspect the release branch.");
  assert.deepEqual(Object.keys(state.messageWrites[0].body).sort(), ["prompt", "request_key"]);
  assert.equal(state.instructions, "Ask before publishing.");
  assert.equal(state.writes.length, 0);
});

test("existing-bot template retry keeps the exact destination and request after an uncertain send", async t => {
  const { page, state } = await open(t, "bots/templates/data-analyst");
  await page.getByRole("button", { name: "Add to an existing bot" }).click();
  const dialog = page.getByRole("dialog", { name: "Add Data Analyst to a bot" });
  await dialog.getByRole("combobox", { name: "Bot", exact: true }).click();
  await page.getByRole("option", { name: "Release helper · Private" }).click();
  state.messageError = 503;
  await dialog.getByRole("button", { name: "Send to bot" }).click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(await dialog.getByLabel("Instructions to send").isEnabled(), false);
  assert.equal(await dialog.getByRole("combobox").isEnabled(), false);
  assert.equal(await dialog.getByRole("link", { name: "Open bot chat" }).getAttribute("href"), "#bots/bot-one/chat");
  const first = structuredClone(state.messageWrites[0]);
  state.messageError = null;
  await dialog.getByRole("button", { name: "Retry send" }).click();
  await page.waitForURL(/#template-session$/);
  assert.equal(state.messageWrites.length, 2);
  assert.deepEqual(state.messageWrites[1], first);
});

test("existing-bot template clears revoked choices and recovers empty and failed lists", async t => {
  const { page, state } = await open(t, "bots/templates/migration-engineer");
  state.status = 503;
  await page.getByRole("button", { name: "Add to an existing bot" }).click();
  const dialog = page.getByRole("dialog", { name: "Add Migration Engineer to a bot" });
  await dialog.getByRole("alert").waitFor();
  state.status = 200;
  state.botChoices = [];
  await dialog.getByRole("button", { name: "Try again" }).click();
  await dialog.getByText("No active bots are available to message.", { exact: false }).waitFor();
  state.botChoices = [state.bot];
  await refresh(page);
  await dialog.getByRole("combobox", { name: "Bot", exact: true }).click();
  await page.getByRole("option", { name: "Release helper · Private" }).click();
  state.botChoices = [];
  await refresh(page);
  await dialog.getByText("This bot is no longer available to message.").waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Send to bot" }).isEnabled(), false);
  assert.equal(state.messageWrites.length, 0);
});

test("existing-bot template denies a revoked send and prevents dismissal while it is pending", async t => {
  const { page, state } = await open(t, "bots/templates/qa-engineer");
  await page.getByRole("button", { name: "Add to an existing bot" }).click();
  const dialog = page.getByRole("dialog", { name: "Add QA Engineer to a bot" });
  await dialog.getByRole("combobox", { name: "Bot", exact: true }).click();
  await page.getByRole("option", { name: "Release helper · Private" }).click();
  let release;
  state.messageGate = new Promise(resolve => { release = resolve; });
  state.messageError = 403;
  const posted = page.waitForRequest(request => new URL(request.url()).pathname.endsWith("/messages"));
  await dialog.getByRole("button", { name: "Send to bot" }).click();
  await posted;
  assert.equal(await dialog.getByRole("button", { name: "Cancel", exact: true }).isEnabled(), false);
  await page.keyboard.press("Escape");
  assert.equal(await dialog.isVisible(), true);
  release();
  await dialog.getByText("Message could not be confirmed.", { exact: true }).waitFor();
  assert.equal(await dialog.getByRole("combobox").count(), 0);
  assert.equal(await dialog.getByRole("button", { name: "Retry send" }).isEnabled(), false);
  assert.equal(state.messageWrites.length, 1);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
});

for (const theme of ["dark", "light"]) for (const width of [1440, 768, 320]) test(`existing-bot template dialog fits at ${width}px in ${theme}`, async t => {
  const { page, state } = await open(t, "bots/templates/qa-engineer", width, theme);
  state.bot.name = "A-very-long-bot-name-".repeat(5).slice(0, 100);
  await page.getByRole("button", { name: "Add to an existing bot" }).click();
  const dialog = page.getByRole("dialog", { name: "Add QA Engineer to a bot" });
  await dialog.getByRole("combobox", { name: "Bot", exact: true }).click();
  await page.getByRole("option").click();
  const bounds = await dialog.boundingBox();
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
  assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 1001);
  assert.equal(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth), true);
  if (width === 320) assert.ok(Number.parseFloat(await dialog.getByLabel("Instructions to send").evaluate(element => getComputedStyle(element).fontSize)) >= 16);
  await dialog.getByLabel("Instructions to send").fill("Review only.");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.textContent === "Add to an existing bot");
  assert.equal(state.messageWrites.length, 0);
});

test("bot templates preview full instructions, cancel without creating and retry the same edited copy", async t => {
  const { page, state } = await open(t, "bots");
  await page.getByRole("link", { name: "Templates", exact: true }).click();
  await page.getByRole("link", { name: /QA Engineer/ }).click();
  const original = await page.getByRole("region", { name: "QA Engineer instructions" }).innerText();
  assert.ok(original.includes("Do not assume a pull-request trigger is installed."));
  await page.getByRole("button", { name: "Use template", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create a bot" });
  assert.equal(await dialog.getByLabel("Instructions", { exact: true }).inputValue(), original);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.textContent === "Use template");
  assert.equal(state.writes.length, 0);
  await page.getByRole("button", { name: "Use template", exact: true }).click();
  await dialog.getByLabel("Name", { exact: true }).fill("Release QA");
  await dialog.getByLabel("Instructions", { exact: true }).fill(original + "\nOnly test the release branch.");
  state.createError = 503;
  await dialog.getByRole("button", { name: "Create bot", exact: true }).click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(await dialog.getByLabel("Name", { exact: true }).inputValue(), "Release QA");
  assert.equal(state.writes.length, 1);
  const submitted = state.writes[0];
  assert.deepEqual(Object.keys(submitted).sort(), ["avatar", "description", "instructions", "name", "request_key"]);
  state.createError = null;
  await dialog.getByRole("button", { name: "Create bot", exact: true }).click();
  await page.waitForURL(/#bots\/bot-one\/chat$/);
  assert.equal(state.writes.length, 2);
  assert.deepEqual(state.writes[1], submitted);
  assert.equal(state.bot.shared, false);
  assert.equal(state.grants.length, 0);
  assert.equal(state.secrets.length, 0);
});

test("bot templates do not leak a canceled draft into blank creation and reject unknown links", async t => {
  const { page, state } = await open(t, "bots/templates/data-analyst");
  await page.getByRole("button", { name: "Use template", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create a bot" });
  await dialog.getByLabel("Name", { exact: true }).fill("Unsaved analyst");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("link", { name: "All templates", exact: true }).click();
  await page.getByRole("link", { name: "All bots", exact: true }).click();
  await page.getByRole("button", { name: "Create bot", exact: true }).click();
  assert.equal(await dialog.getByLabel("Name", { exact: true }).inputValue(), "");
  assert.equal(await dialog.getByLabel("Instructions", { exact: true }).inputValue(), "");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.goto(fixture.base + "/#bots/templates/not-a-template");
  await page.getByRole("heading", { name: "Template not found" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Use template" }).count(), 0);
  assert.equal(state.writes.length, 0);
});

test("bot template creation cannot redirect a page that has been left", async t => {
  const { page, state } = await open(t, "bots/templates/migration-engineer");
  let release;
  state.createGate = new Promise(resolve => { release = resolve; });
  await page.getByRole("button", { name: "Use template", exact: true }).click();
  const posted = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/bots");
  await page.getByRole("button", { name: "Create bot", exact: true }).click();
  await posted;
  await page.getByRole("dialog", { name: "Create a bot" }).getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("link", { name: "All templates", exact: true }).click();
  await page.getByRole("heading", { name: "Bot templates", exact: true }).waitFor();
  const finished = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/bots");
  release();
  await (await finished).finished();
  await page.getByRole("link", { name: /Data Analyst/ }).waitFor();
  assert.ok(page.url().endsWith("#bots/templates"));
  assert.equal(state.writes.length, 1);
});

for (const theme of ["dark", "light"]) for (const width of [1440, 768, 320]) test(`bot templates fit at ${width}px in ${theme}`, async t => {
  const { page } = await open(t, "bots/templates", width, theme);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByRole("link", { name: /Migration Engineer/ }).click();
  if (width === 1440) await page.getByRole("button", { name: "Bots", exact: true }).waitFor();
  await page.getByRole("region", { name: "Migration Engineer instructions" }).focus();
  await page.keyboard.press("Tab");
  await page.getByRole("button", { name: "Use template", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create a bot" });
  await dialog.getByLabel("Name", { exact: true }).fill("A-very-long-bot-name-".repeat(5).slice(0, 100));
  const bounds = await dialog.boundingBox();
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
  assert.equal(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth), true);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.textContent === "Use template");
  if (process.env.MOYAI_UI_CAPTURE_DIR) {
    await fs.mkdir(process.env.MOYAI_UI_CAPTURE_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.MOYAI_UI_CAPTURE_DIR, `bot-templates-${width}-${theme}.png`), fullPage: true });
  }
});

test("cross-bot work preserves filters in the route and opens exact sessions", async t => {
  const { page, state } = await open(t, "bots");
  await page.getByRole("link", { name: "All bot work", exact: true }).click();
  const list = page.getByRole("list", { name: "Work across bots" });
  await list.getByRole("link", { name: /QA helper/ }).waitFor();
  assert.equal(await list.getByRole("link", { name: /QA helper/ }).getAttribute("href"), "#child-chat");
  await page.getByRole("button", { name: "Needs input", exact: true }).click();
  await list.getByRole("link", { name: /Release helper/ }).waitFor({ state: "hidden" });
  await list.getByRole("link", { name: /QA helper/ }).waitFor();
  assert.equal(await list.getByRole("link", { name: /Release helper/ }).count(), 0);
  await page.getByRole("searchbox", { name: "Search bot work" }).fill("QA");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.waitForURL(/view=waiting.*search=QA/);
  await page.getByRole("link", { name: "All bots", exact: true }).click();
  await page.getByRole("heading", { name: "Bots", exact: true }).waitFor();
  await page.goBack();
  await list.getByRole("link", { name: /QA helper/ }).waitFor();
  assert.equal(await page.getByRole("searchbox", { name: "Search bot work" }).inputValue(), "QA");
  assert.equal(await page.getByRole("button", { name: "Needs input", exact: true }).getAttribute("aria-pressed"), "true");
  await page.getByRole("searchbox", { name: "Search bot work" }).fill("all");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByRole("heading", { name: "No sessions need input" }).waitFor();
  assert.equal(state.overviewRequests.at(-1).search, "all");
  const literalQuery = "QA / %2F";
  await page.getByRole("searchbox", { name: "Search bot work" }).fill(literalQuery);
  const queryResponse = page.waitForResponse(response => response.url().includes("/api/bot-work?")
    && new URL(response.url()).searchParams.get("search") === literalQuery);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await queryResponse;
  assert.equal(state.overviewRequests.at(-1).search, literalQuery);
  await page.getByRole("heading", { name: "Bot work", exact: true }).waitFor();
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await list.getByRole("link", { name: /Release helper/ }).waitFor();
  assert.equal(state.writes.length, 0);
});

test("cross-bot work clears revoked content and keeps cursor recovery available", async t => {
  const { page, state } = await open(t, "bots/work");
  const list = page.getByRole("list", { name: "Work across bots" });
  await list.waitFor();
  state.overview.next_cursor = "page-one";
  state.olderOverview = { items: [{ ...state.overview.items[0], session_id: "older-chat", title: "Earlier work" }], next_cursor: null };
  await page.getByRole("button", { name: "Refresh work" }).click();
  await page.getByRole("link", { name: "Older sessions" }).click();
  await list.getByRole("link", { name: /Earlier work/ }).waitFor();
  state.overviewError = 404;
  await page.getByRole("button", { name: "Refresh work" }).click();
  await page.getByRole("alert").filter({ hasText: "Work access unavailable." }).waitFor();
  assert.equal(await list.count(), 0);
  state.overviewError = null;
  await page.getByRole("link", { name: "Newest sessions" }).click();
  await list.waitFor();
  let release;
  state.overviewGate = new Promise(resolve => { release = resolve; });
  const stale = page.waitForRequest(/\/api\/bot-work/);
  await page.getByRole("button", { name: "Refresh work" }).click();
  await stale;
  state.overviewGate = null;
  state.overview.items = [];
  await page.getByRole("button", { name: "Refresh work" }).click();
  await page.getByRole("heading", { name: "No matching work" }).waitFor();
  release();
  assert.equal(await list.count(), 0);
});

for (const theme of ["dark", "light"]) for (const width of [1440, 768, 320]) test(`cross-bot work fits at ${width}px in ${theme}`, async t => {
  const { page, state } = await open(t, "bots/work", width, theme);
  state.overview.items[1].title = "Long-session-name-".repeat(20);
  state.overview.items[1].bot_name = "Long-bot-name-".repeat(20);
  await page.getByRole("button", { name: "Refresh work" }).click();
  await page.getByRole("list", { name: "Work across bots" }).getByRole("link", { name: /Long-bot-name/ }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const active = page.getByRole("button", { name: "Active", exact: true });
  await active.focus(); await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "No matching work" }).waitFor();
  await page.waitForFunction(el => el === document.activeElement, await active.elementHandle());
  if (process.env.MOYAI_UI_CAPTURE_DIR) {
    await fs.mkdir(process.env.MOYAI_UI_CAPTURE_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.MOYAI_UI_CAPTURE_DIR, `bot-overview-${width}-${theme}.png`), fullPage: true });
  }
});

for (const width of [1440, 768, 320]) for (const theme of ["dark", "light"]) {
  test(`Delete bot confirms its name, permits cancellation and shows cleanup status ${width}px ${theme}`, async t => {
    const { page, state } = await open(t, "bots/bot-one/general", width, theme);
    const trigger = page.getByRole("button", { name: "Delete bot", exact: true });
    await trigger.click();
    let dialog = page.getByRole("dialog", { name: "Delete Release helper?" });
    const confirm = dialog.getByRole("button", { name: "Delete permanently" });
    assert.equal(await confirm.isDisabled(), true);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(state.writes.length, 0);
    await trigger.click();
    dialog = page.getByRole("dialog", { name: "Delete Release helper?" });
    await dialog.getByLabel("Type Release helper to confirm").fill("Release helper");
    const bounds = await dialog.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
    await dialog.getByRole("button", { name: "Delete permanently" }).click();
    await page.getByRole("heading", { name: "Deleting bot…" }).waitFor();
    assert.equal(state.writes.length, 1);
    assert.equal(state.writes[0].revision, 1);
    assert.ok(state.writes[0].request_key);
    assert.equal(await page.getByRole("textbox", { name: "Instructions", exact: true }).count(), 0);
    state.bot.state = "deleted";
    await page.getByRole("button", { name: "Refresh status" }).click();
    await page.getByRole("heading", { name: "Bot deleted", exact: true }).waitFor();
  });
}

test("Deletion refuses stale confirmation and disappears after management access loss", async t => {
  const { page, state } = await open(t);
  await page.getByRole("button", { name: "Delete bot", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Delete Release helper?" });
  await dialog.getByLabel("Type Release helper to confirm").fill("Release helper");
  state.bot.revision += 1;
  await refresh(page);
  await dialog.getByText(/This bot changed/).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Delete permanently" }).isDisabled(), true);
  state.bot.can_delete = false;
  await refresh(page);
  await dialog.waitFor({ state: "hidden" });
  assert.equal(state.writes.length, 0);
});

test("Restart explains its scope, preserves a settings draft and requires confirmation", async t => {
  const { page, state } = await open(t);
  await page.getByRole("textbox", { name: "Instructions", exact: true }).fill("My unsaved instructions.");
  const trigger = page.getByRole("button", { name: "Restart chat", exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Restart this bot’s chat?" });
  await dialog.getByText(/Child sessions and Slack threads continue independently/).waitFor();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.textContent === "Restart chat");
  assert.equal(state.writes.length, 0);
  assert.equal(await trigger.evaluate(element => element === document.activeElement), true);
  await trigger.click();
  await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(state.writes, [{ revision: 1, action: "restart" }]);
  assert.equal(await page.getByRole("textbox", { name: "Instructions", exact: true }).inputValue(), "My unsaved instructions.");
});

test("A stale restart confirmation cannot target the replacement chat", async t => {
  const { page, state } = await open(t);
  await page.getByRole("button", { name: "Restart chat", exact: true }).click();
  state.bot.revision = 2;
  await refresh(page);
  await page.getByRole("button", { name: "Load latest settings", includeHidden: true }).waitFor();
  await page.getByRole("dialog").getByRole("button", { name: "Confirm", exact: true }).click();
  await page.getByRole("dialog").getByRole("alert").filter({ hasText: "This bot changed" }).waitFor();
  assert.deepEqual(state.writes, [{ revision: 1, action: "restart" }]);
});

test("Chat history pages through stable cursors and clears after permission loss", async t => {
  const { page, state } = await open(t, "bots/bot-one/history");
  state.history.next_cursor = "old-chat";
  state.olderHistory = { items: [{ session_id: "oldest-chat", title: "Archived context", created_at: "2026-11-26T12:00:00Z", current: false }], next_cursor: null };
  await refresh(page);
  await page.getByRole("button", { name: "Older chats" }).click();
  assert.equal(await page.getByRole("link", { name: /Archived context/ }).getAttribute("href"), "#oldest-chat");
  assert.equal(await page.getByRole("link", { name: /Current chat/ }).count(), 0);
  await page.getByRole("button", { name: "Newer chats" }).click();
  await page.getByRole("link", { name: /Current chat/ }).waitFor();
  state.bot.permissions = { can_use: false, can_configure: true, can_share: false };
  await refresh(page);
  await page.getByRole("alert").filter({ hasText: "permission to read" }).waitFor();
  assert.equal(await page.getByRole("link", { name: /Previous chat/ }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "Chat history", exact: true }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "Work", exact: true }).count(), 0);
});

for (const width of [1440, 768, 320]) for (const theme of ["dark", "light"]) {
  test(`Chat history and restart confirmation fit ${width}px in ${theme}`, async t => {
    const { page } = await open(t, "bots/bot-one/history", width, theme);
    const link = page.getByRole("link", { name: /Previous chat/ });
    await link.waitFor();
    await link.focus();
    assert.equal(await link.evaluate(element => element === document.activeElement), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.getByRole("link", { name: "General", exact: true }).click();
    await page.getByRole("button", { name: "Restart chat", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    assert.equal(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth), true);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  });
}

test("Bot drafts survive a failed refresh and subsequent successful reads", async t => {
  const { page, state } = await open(t);
  const instructions = page.getByRole("textbox", { name: "Instructions", exact: true });
  await instructions.fill("Unsaved instructions that must survive.");
  state.status = 503;
  await refresh(page);
  await page.getByRole("alert").filter({ hasText: "Temporarily unavailable" }).first().waitFor();
  assert.equal(await instructions.inputValue(), "Unsaved instructions that must survive.");
  state.status = 200;
  await refresh(page);
  await page.waitForFunction(() => !document.querySelector('[role="alert"]'));
  assert.equal(await instructions.inputValue(), "Unsaved instructions that must survive.");
});

test("Permission loss clears instructions and sharing controls immediately after revalidation", async t => {
  const { page, state } = await open(t);
  await page.getByRole("textbox", { name: "Instructions", exact: true }).waitFor();
  state.bot.permissions = { can_use: true, can_configure: false, can_share: false };
  await refresh(page);
  await page.getByRole("textbox", { name: "Instructions", exact: true }).waitFor({ state: "hidden" });
  // Sharing still exposes resource metadata; permission loss hides management.
  assert.equal(await page.getByRole("button", { name: "Manage sharing", exact: false }).count(), 0);
  await page.goto(fixture.base + "/#bots/bot-one/sharing");
  await page.getByRole("alert").filter({ hasText: "do not have permission" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Add person" }).count(), 0);
});

async function addConnectionDialog(page, personal = false, extra = []) {
  await page.route(/\/api\/connections(?:\?|$)/, route => route.fulfill({ json: [{
    id: "connection-one", name: "Release repository", kind: "github", owner_id: "viewer",
    shared: false, enabled: true, read_only: false, revision: 1,
    policy: { require_approval: false, allowed_tools: null, oauth: false }, source: null, attention: null,
  }, ...extra] }));
  const name = personal ? "Give personal read access" : "Add connection";
  await page.getByRole("button", { name, exact: true }).click();
  const dialog = page.getByRole("dialog", { name, exact: true });
  await dialog.getByRole("combobox", { name: "Connected account" }).click();
  if (personal) assert.deepEqual(await page.getByRole("option").allTextContents(), ["Release repository · github", "Personal Slack · slack"]);
  await page.getByRole("option", { name: "Release repository · github" }).click();
  return dialog;
}

test("Bot connection grants require acknowledgement and preserve selected limits", async t => {
  const { page, state } = await open(t, "bots/bot-one/access");
  const dialog = await addConnectionDialog(page);
  assert.equal(await dialog.getByRole("button", { name: "Grant access" }).isEnabled(), false);
  await dialog.getByRole("checkbox", { name: "Read only", exact: false }).uncheck();
  await dialog.getByRole("checkbox", { name: "I understand", exact: false }).check();
  await dialog.getByRole("button", { name: "Grant access" }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByText("Given by Alex Example · github").waitFor();
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].read_only, false);
  assert.equal(state.writes[0].require_approval, true);
  assert.equal(state.writes[0].connection_id, "connection-one");
  assert.equal(state.writes[0].slack_allowed, false);
  await page.getByText("Direct Slack tool use is not granted", { exact: true }).waitFor();
});

test("Slack account access requires separate consent and discloses the channel audience", async t => {
  const { page, state } = await open(t, "bots/bot-one/access");
  const dialog = await addConnectionDialog(page);
  const consent = dialog.getByRole("checkbox", { name: "Allow use in Slack", exact: false });
  assert.equal(await consent.isChecked(), false);
  await dialog.getByText(/including people without Moyai access/).waitFor();
  await consent.check();
  await dialog.getByRole("checkbox", { name: "I understand", exact: false }).check();
  await dialog.getByRole("button", { name: "Grant access" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(state.writes[0].slack_allowed, true);
  await page.getByText("Available in web chat and enabled Slack conversations", { exact: true }).waitFor();
});

test("Open connection grants close on configure loss and stale drafts cannot save", async t => {
  const { page, state } = await open(t, "bots/bot-one/access");
  const dialog = await addConnectionDialog(page);
  await dialog.getByRole("checkbox", { name: "I understand", exact: false }).check();
  state.bot.revision += 1;
  await dialog.getByRole("button", { name: "Grant access" }).click();
  await dialog.getByRole("alert").filter({ hasText: "Access changed" }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Grant access" }).isEnabled(), false);
  await dialog.getByRole("button", { name: "Review latest connections" }).click();
  assert.equal(await dialog.getByRole("checkbox").count(), 0);
  state.bot.permissions = { can_use: true, can_configure: false, can_share: false };
  await refresh(page);
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("button", { name: "Add connection", exact: true }).count(), 0);
  assert.equal(state.writes.length, 1);
  state.canGivePersonal = false; await refresh(page);
  await page.getByRole("button", { name: "Give personal read access", exact: true }).waitFor({ state: "hidden" });
});

for (const theme of ["dark", "light"]) for (const width of [1440, 768, 320]) test(`personal read access filters owners and withdraws after membership loss at ${width}px in ${theme}`, async t => {
  const { page, state } = await open(t, "bots/bot-one/access", width, theme);
  state.bot.permissions = { can_use: true, can_configure: false, can_share: false }; await refresh(page);
  const account = { owner_id: "viewer", enabled: true, shared: false, kind: "slack", revision: 4, source: "product", read_only: true, policy: { require_approval: true } };
  const dialog = await addConnectionDialog(page, true, [
    { ...account, id: "personal-slack", name: "Personal Slack" }, { ...account, id: "shared", name: "Shared", shared: true },
    { ...account, id: "foreign", name: "Foreign", owner_id: "someone-else" }, { ...account, id: "disabled", name: "Disabled", enabled: false },
    { ...account, id: "gateway", name: "Personal gateway", kind: "litellm" }, { ...account, id: "custom", name: "Custom MCP", kind: "mcp" },
  ]);
  await dialog.getByRole("combobox").click(); await page.getByRole("option", { name: "Personal Slack · slack" }).click();
  assert.equal(await dialog.getByRole("checkbox").count(), 1);
  await dialog.getByText("Custom connections require a bot configurer.", { exact: true }).waitFor();
  await dialog.getByText(/Bot members, authorized peers and schedules/).waitFor();
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
  await dialog.getByRole("checkbox", { name: "I understand", exact: false }).check();
  await dialog.getByRole("button", { name: "Grant access" }).click(); await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(state.connectionWrites, [{ path: "/api/bots/bot-one/connections/personal",
    body: { revision: 1, connection_id: "personal-slack", connection_revision: 4, acknowledge_access: true } }]);
  state.botChoices = []; state.grants[0].bot_name = null; state.bot.name = "Private rename";
  await page.getByRole("button", { name: "All bots", exact: true }).click();
  await refresh(page);
  await page.getByRole("heading", { name: "Create your first bot", exact: true }).waitFor();
  assert.equal(state.givenReads, 0);
  await page.getByRole("link", { name: "Connections you’ve given", exact: true }).click();
  const given = page.getByRole("region", { name: "Connections you’ve given" });
  await given.getByText("Bot: bot-one", { exact: true }).waitFor(); assert.equal(await page.getByText("Private rename").count(), 0);
  await given.getByRole("button", { name: "Remove", exact: true }).click(); state.grants[0].revision = 2;
  const removal = page.getByRole("dialog", { name: "Remove connection access?" });
  await removal.getByRole("button", { name: "Remove access" }).click();
  await removal.getByRole("button", { name: "Review latest access" }).click();
  await removal.getByRole("button", { name: "Remove access" }).click(); await removal.waitFor({ state: "hidden" });
  await given.getByText("You have no current connection grants.").waitFor();
  assert.deepEqual(state.connectionWrites.slice(1).map(write => write.body.revision), [1, 2]);
});

for (const width of [1440, 768, 320]) test(`Bot access controls and account dialog fit at ${width}px`, async t => {
  const { page } = await open(t, "bots/bot-one/access", width);
  await page.getByRole("heading", { name: "What it can access", exact: true }).waitFor();
  const dialog = await addConnectionDialog(page);
  assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  const rect = await dialog.boundingBox();
  assert.ok(rect.x >= 0 && rect.x + rect.width <= width);
  await page.route(/\/api\/connections(?:\?|$)/, route => route.fulfill({ status: 403, json: { detail: "Account settings unavailable." } }));
  await refresh(page); await dialog.getByText("Account settings unavailable.").first().waitFor();
  assert.equal(await dialog.getByRole("combobox").count(), 0);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("External changes retain the draft and block stale saves until the user loads the new revision", async t => {
  const { page, state } = await open(t);
  const instructions = page.getByRole("textbox", { name: "Instructions", exact: true });
  await instructions.fill("My unsaved draft.");
  state.bot.revision = 2;
  state.instructions = "Another person's saved edit.";
  await refresh(page);
  await page.getByRole("button", { name: "Load latest settings", exact: true }).waitFor();
  assert.equal(await instructions.inputValue(), "My unsaved draft.");
  assert.equal(await page.getByRole("button", { name: "Save changes", exact: true }).isEnabled(), false);
  await page.getByRole("button", { name: "Load latest settings", exact: true }).click();
  assert.equal(await instructions.inputValue(), "Another person's saved edit.");
  await instructions.fill("Reviewed and updated.");
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await page.getByText("Saved", { exact: true }).waitFor();
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].revision, 2);
});

test("Configure permission alone does not expose creator archive controls", async t => {
  const { page, state } = await open(t);
  await page.getByRole("button", { name: "Archive bot" }).waitFor();
  state.bot.can_archive = false;
  await refresh(page);
  await page.getByRole("button", { name: "Archive bot" }).waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("button", { name: "Save changes", exact: true }).isEnabled(), true);
});

for (const width of [1440, 768, 320]) test(`Bots search and filter remain separate and usable at ${width}px`, async t => {
  const { page } = await open(t, "bots", width);
  const search = page.getByRole("searchbox", { name: "Search bots" });
  const filter = page.getByRole("combobox", { name: "Filter bots" });
  const a = await search.boundingBox(), b = await filter.boundingBox();
  assert.ok(a.width > Math.min(200, width / 2));
  assert.ok(a.x + a.width <= b.x + 1 || a.y + a.height <= b.y + 1);
  await search.fill("no matching bot");
  await page.getByRole("heading", { name: "No matching bots" }).waitFor();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.getByRole("heading", { name: "Release helper" }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

async function installedSlack(page, state) {
  Object.assign(state.slack, {
    configured: true, connected: true, app_id: "ATEST0001", team_id: "TEXAMPLE1",
    team_name: "Example workspace", bot_user_id: "UBOT00001",
  });
  await refresh(page);
  await page.getByText("Installed in Example workspace", { exact: true }).waitFor();
}

test("Expired Slack callbacks remain visible when returning to the Bots inventory", async t => {
  const { page } = await open(t, "bots");
  await page.goto(fixture.base + "/?bot_slack=expired#bots");
  await page.getByRole("status").filter({ hasText: "authorization expired" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.has("bot_slack"), false);
});

test("Slack setup uses generated mutations, clears secrets on close, and preserves drafts after failure", async t => {
  const { page, state } = await open(t, "bots/bot-one/slack");
  await page.getByRole("button", { name: "Set up app", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Set up Slack app" });
  await dialog.getByRole("textbox", { name: "App ID", exact: true }).fill("ATEST0001");
  await dialog.getByRole("textbox", { name: "Client ID", exact: true }).fill("123.456");
  await dialog.getByLabel("Client secret", { exact: true }).fill("synthetic-client-secret");
  await dialog.getByLabel("Signing secret", { exact: true }).fill("synthetic-signing-secret");
  assert.equal(await dialog.getByLabel("Client secret", { exact: true }).getAttribute("type"), "password");
  assert.equal(await dialog.getByRole("link", { name: "Create app in Slack" }).getAttribute("href"), "https://api.slack.com/apps?new_app=1");
  state.slackWriteError = true;
  await dialog.getByRole("button", { name: "Save app credentials" }).click();
  await dialog.getByRole("alert").filter({ hasText: "could not complete" }).waitFor();
  assert.equal(await dialog.getByLabel("Client secret", { exact: true }).inputValue(), "synthetic-client-secret");
  state.slackWriteError = false;
  await dialog.getByRole("button", { name: "Save app credentials" }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByText("App ATEST0001", { exact: true }).waitFor();
  assert.deepEqual(state.writes.at(-1), {
    revision: 1, app_id: "ATEST0001", client_id: "123.456", client_secret: "synthetic-client-secret", signing_secret: "synthetic-signing-secret",
  });
  await page.getByRole("button", { name: "Edit app", exact: true }).click();
  assert.equal(await dialog.getByLabel("Client secret", { exact: true }).inputValue(), "");
  assert.equal(await dialog.getByLabel("Signing secret", { exact: true }).inputValue(), "");
});

test("Slack channels keep selections across pages and failed saves without selecting unjoined private channels", async t => {
  const { page, state } = await open(t, "bots/bot-one/slack");
  await installedSlack(page, state);
  await page.getByRole("button", { name: "Select channels", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Select Slack channels" });
  await dialog.getByRole("checkbox", { name: /releases/ }).check();
  assert.equal(await dialog.getByRole("checkbox", { name: /private-review/ }).isEnabled(), false);
  await dialog.getByRole("button", { name: "Next page" }).click();
  await dialog.getByRole("checkbox", { name: /engineering/ }).check();
  await dialog.getByRole("button", { name: "Previous page" }).click();
  assert.equal(await dialog.getByRole("checkbox", { name: /releases/ }).isChecked(), true);
  state.slackWriteError = true;
  await dialog.getByRole("button", { name: "Save channels" }).click();
  await dialog.getByRole("alert").filter({ hasText: "could not complete" }).waitFor();
  assert.equal(await dialog.getByRole("checkbox", { name: /releases/ }).isChecked(), true);
  state.slackWriteError = false;
  await dialog.getByRole("button", { name: "Save channels" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(state.slack.selected_channels, ["CPUBLIC01", "CSECOND01"]);
  await page.getByText("2 selected. Private channels require an invitation.", { exact: true }).waitFor();
});

test("Slack channel errors are retryable and stale selections cannot overwrite newer settings", async t => {
  const { page, state } = await open(t, "bots/bot-one/slack");
  await installedSlack(page, state);
  state.channelError = true;
  await page.getByRole("button", { name: "Select channels", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Select Slack channels" });
  await dialog.getByRole("button", { name: "Try again" }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Save channels" }).isEnabled(), false);
  state.channelError = false;
  await dialog.getByRole("button", { name: "Try again" }).click();
  await dialog.getByRole("checkbox", { name: /releases/ }).check();
  state.bot.revision += 1;
  await refresh(page);
  await dialog.getByRole("alert").filter({ hasText: "changed while" }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Save channels" }).isEnabled(), false);
  assert.equal(await dialog.getByRole("checkbox", { name: /releases/ }).isChecked(), true);
  assert.equal(state.writes.length, 0);
});

test("Slack creator and configure permissions fence open secrets and channel dialogs", async t => {
  const { page, state } = await open(t, "bots/bot-one/slack");
  await page.getByRole("button", { name: "Set up app", exact: true }).click();
  const app = page.getByRole("dialog", { name: "Set up Slack app" });
  await app.getByLabel("Client secret", { exact: true }).fill("synthetic-secret");
  state.bot.owner_id = "other";
  await refresh(page);
  await app.waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("button", { name: "Set up app", exact: true }).count(), 0);
  await installedSlack(page, state);
  await page.getByRole("button", { name: "Select channels", exact: true }).click();
  const channels = page.getByRole("dialog", { name: "Select Slack channels" });
  await channels.getByRole("checkbox", { name: /releases/ }).waitFor();
  state.bot.permissions.can_configure = false;
  await refresh(page);
  await channels.waitFor({ state: "hidden" });
  await page.getByRole("alert").filter({ hasText: "do not have permission" }).waitFor();
  assert.equal(state.writes.length, 0);
});

for (const [width, theme] of [[1440, "dark"], [320, "light"]]) test(`Teams connects, offers its app download and disconnects at ${width}px ${theme}`, async t => {
  const { page, state } = await open(t, "bots/bot-one/teams", width, theme);
  const app = "11111111-1111-1111-1111-111111111111";
  assert.equal(await page.getByLabel("Messaging endpoint").inputValue(), "https://moyai.example.test/hooks/bots/bot-one/teams");
  await page.getByLabel("Application (client) ID").fill(app.toUpperCase());
  await page.getByLabel("Client secret").fill("synthetic");
  await page.getByRole("button", { name: "Connect Teams", exact: true }).click();
  await page.getByText(`Application ${app} in tenant 22222222-2222-2222-2222-222222222222`).waitFor();
  assert.deepEqual(state.writes, [{ revision: 1, app_id: app, client_secret: "synthetic" }]);
  assert.equal(await page.getByLabel("Client secret").inputValue(), "");
  // A plain browser download: the server names the file and sends the zip.
  const download = page.getByRole("link", { name: "Download Teams app", exact: true });
  assert.deepEqual([await download.getAttribute("href"), await download.getAttribute("download")], ["/api/bots/bot-one/teams/package", ""]);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (process.env.MOYAI_UI_CAPTURE_DIR) {
    await fs.mkdir(process.env.MOYAI_UI_CAPTURE_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.MOYAI_UI_CAPTURE_DIR, `bot-teams-${width}-${theme}.png`), fullPage: true });
  }
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await page.getByRole("dialog", { name: "Disconnect Teams" }).getByRole("button", { name: "Disconnect", exact: true }).click();
  await page.getByRole("button", { name: "Connect Teams", exact: true }).waitFor();
  assert.deepEqual(state.writes[1], { revision: 2 });
});

test("Teams asks for the tenant of the bot's application where the installation names none", async t => {
  const { page, state } = await open(t, "bots/bot-one/teams");
  const app = "11111111-1111-1111-1111-111111111111", tenant = "abcdef33-3333-3333-3333-333333333333";
  await page.getByLabel("Application (client) ID").waitFor();
  assert.equal(await page.getByLabel("Directory (tenant) ID").count(), 0);
  state.teamsTenantUnnamed = true;
  await page.reload();
  await page.getByLabel("Application (client) ID").fill(app);
  await page.getByLabel("Client secret").fill("synthetic");
  const connect = page.getByRole("button", { name: "Connect Teams", exact: true });
  assert.equal(await connect.isDisabled(), true);
  await page.getByLabel("Directory (tenant) ID").fill(tenant.toUpperCase());
  await connect.click();
  await page.getByText(`Application ${app} in tenant ${tenant}`).waitFor();
  assert.deepEqual(state.writes, [{ revision: 1, app_id: app, client_secret: "synthetic", tenant_id: tenant }]);
  assert.equal(await page.getByLabel("Directory (tenant) ID").inputValue(), "");
});

test("Slack disconnect explains local removal and requires the explicit action", async t => {
  const { page, state } = await open(t, "bots/bot-one/slack");
  await installedSlack(page, state);
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Disconnect Slack?" });
  await dialog.getByText(/app stays installed in Slack/).waitFor();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(state.writes.length, 0);
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await dialog.getByRole("button", { name: "Disconnect Slack", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Add to Slack", exact: true }).waitFor();
  assert.equal(state.slack.connected, false);
  assert.deepEqual(state.writes, [{ revision: 1 }]);
});

for (const [width, theme] of [[1440, "dark"], [768, "light"], [320, "dark"]]) {
  test(`Slack message access requires shared-context consent at ${width}px ${theme}`, async t => {
    const { page, state } = await open(t, "bots/bot-one/slack", width, theme);
    await page.getByRole("button", { name: "Change message access" }).click();
    const dialog = page.getByRole("dialog", { name: "Who can message this bot" });
    const choice = dialog.getByRole("combobox", { name: "Message access" });
    await choice.click();
    await page.getByRole("option", { name: "Organization members", exact: true }).click();
    await dialog.getByText(/Slack access does not grant web history/).waitFor();
    const save = dialog.getByRole("button", { name: "Save message access" });
    assert.equal(await save.isEnabled(), false);
    await dialog.getByRole("checkbox", { name: /I understand/ }).check();
    state.slackWriteError = true;
    await save.click();
    await dialog.getByRole("alert").waitFor();
    assert.equal(await dialog.getByRole("checkbox").isChecked(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    state.slackWriteError = false;
    await save.click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(state.writes.at(-1), {
      revision: 1, sender_policy: "organization_members", acknowledge_shared_context: true,
    });
    assert.equal(state.bot.shared, false);
    await page.getByText("Organization members", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Change message access" }).click();
    await choice.click();
    await page.getByRole("option", { name: "People with access", exact: true }).click();
    await save.click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(state.slack.sender_policy, "people_with_access");
  });
}

test("Slack policy disables unavailable organization access and fences stale settings and permission loss", async t => {
  const { page, state } = await open(t, "bots/bot-one/slack");
  state.slack.organization_policy_available = false;
  await refresh(page);
  await page.getByRole("button", { name: "Change message access" }).click();
  const dialog = page.getByRole("dialog", { name: "Who can message this bot" });
  await dialog.getByRole("combobox", { name: "Message access" }).click();
  assert.equal(await page.getByRole("option", { name: "Organization members" }).isEnabled(), false);
  await page.keyboard.press("Escape");
  state.bot.revision += 1;
  await refresh(page);
  await dialog.getByRole("alert").filter({ hasText: "changed while" }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Save message access" }).isEnabled(), false);
  state.bot.permissions.can_configure = false;
  await refresh(page);
  await dialog.waitFor({ state: "hidden" });
  assert.equal(state.writes.length, 0);
});

test("bot models save independently with keyboard selection and preserve stale drafts", async t => {
  const { page, state } = await open(t, "bots/bot-one/models");
  const coordinator = page.getByRole("combobox", { name: "Coordinator model", exact: true });
  const child = page.getByRole("combobox", { name: "New session model", exact: true });
  await child.click();
  await page.getByRole("option", { name: "child", exact: true }).click();
  // Radix restores focus when its closing scope unmounts; let that settle before
  // moving to a different trigger, or its cleanup can steal the next keystroke.
  await page.waitForFunction(el => document.activeElement === el, await child.elementHandle());
  await coordinator.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("listbox").waitFor();
  await page.getByRole("option", { name: "test", exact: true }).focus();
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(() => document.activeElement?.textContent === "coordinator");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Save models" }).click();
  await page.getByRole("status").filter({ hasText: "Saved" }).waitFor();
  assert.deepEqual(state.writes, [{ revision: 1, coordinator_model: "coordinator", child_model: "child" }]);
  state.bot.revision += 1;
  state.models.child_model = null;
  await refresh(page);
  await page.getByRole("button", { name: "Load latest models" }).waitFor();
  assert.equal(await child.innerText(), "child");
  assert.equal(await page.getByRole("button", { name: "Save models" }).isEnabled(), false);
  await page.getByRole("button", { name: "Load latest models" }).click();
  assert.equal(await child.innerText(), "Same as coordinator");
});

test("bot memory filters, reads inert content, cancels and deletes the reviewed version", async t => {
  const { page, state } = await open(t, "bots/bot-one/memory");
  await page.getByText(/Saved notes shared across this bot/).waitFor();
  await page.getByRole("button", { name: "MEMORY.md", exact: true }).click();
  const contents = page.getByLabel("Contents of MEMORY.md");
  await contents.waitFor();
  assert.equal(await contents.innerText(), "Release notes belong to the bot.");
  const trigger = page.getByRole("button", { name: "Delete file", exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Delete saved file?" });
  await dialog.getByText(/running sessions can save/).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(state.writes.length, 0);
  await page.waitForFunction(el => document.activeElement === el, await trigger.elementHandle());
  await trigger.click();
  await dialog.getByRole("button", { name: "Delete saved file", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Saved file deleted." }).waitFor();
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].path, "MEMORY.md");
  assert.equal(state.writes[0].version, "1");
  assert.equal(state.writes[0].scope_id, state.memoryScope);
  assert.ok(state.writes[0].request_key);
  await page.getByRole("textbox", { name: "Filter memory by path prefix" }).fill("no-matches/");
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("heading", { name: "No matching files" }).waitFor();
  await page.getByRole("button", { name: "Clear filter" }).click();
  await page.getByRole("button", { name: "projects/release.md", exact: true }).waitFor();
});

test("older bots describe audience memory without implying a migration", async t => {
  const { page, state } = await open(t, "bots/bot-one/memory");
  state.memoryPolicy = "audience";
  await refresh(page);
  await page.getByText(/This older bot keeps separate memories/).waitFor();
  assert.equal(await page.getByText(/Saved notes shared across this bot/).count(), 0);
});

test("bot memory rejects stale deletion and clears protected content when scope changes", async t => {
  const { page, state } = await open(t, "bots/bot-one/memory");
  await page.getByRole("button", { name: "MEMORY.md", exact: true }).click();
  await page.getByRole("button", { name: "Delete file", exact: true }).click();
  state.memories["MEMORY.md"] = { content: "New note", version: "3", truncated: false };
  await page.getByRole("button", { name: "Delete saved file", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "changed" }).waitFor();
  assert.equal(state.memories["MEMORY.md"].content, "New note");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByLabel("Contents of MEMORY.md").filter({ hasText: "New note" }).waitFor();
  state.memoryScope = "b".repeat(64);
  state.memories = {};
  await refresh(page);
  await page.getByRole("heading", { name: "No saved memories yet" }).waitFor();
  assert.equal(await page.getByLabel("Contents of MEMORY.md").count(), 0);
});

test("bot memory permission loss closes deletion and clears stale asynchronous reads", async t => {
  const { page, state } = await open(t, "bots/bot-one/memory");
  await page.getByRole("button", { name: "MEMORY.md", exact: true }).click();
  await page.getByRole("button", { name: "Delete file", exact: true }).click();
  state.bot.permissions.can_configure = false;
  await refresh(page);
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("button", { name: "Delete file", exact: true }).count(), 0);
  await page.getByLabel("Contents of MEMORY.md").waitFor();
  let release;
  state.memoryGate = new Promise(resolve => { release = resolve; });
  await refresh(page);
  state.bot.permissions.can_use = false;
  await refresh(page);
  await page.getByRole("alert").filter({ hasText: "do not have permission" }).waitFor();
  release();
  assert.equal(await page.getByLabel("Contents of MEMORY.md").count(), 0);
  assert.equal(state.writes.length, 0);
});

for (const theme of ["dark", "light"]) for (const width of [1440, 768, 320]) test(`bot memory fits at ${width}px in ${theme}`, async t => {
  const { page, state } = await open(t, "bots/bot-one/memory", width, theme);
  const name = "projects/" + "long-filename-".repeat(12) + ".md";
  state.memories[name] = { content: "<script>Not executable</script>\n" + "long-text-".repeat(300), version: "3", truncated: true };
  await refresh(page);
  await page.getByRole("button", { name, exact: true }).click();
  const content = page.getByLabel(`Contents of ${name}`);
  await content.waitFor();
  assert.equal(await content.locator("script").count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByRole("button", { name: "Delete file", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Delete saved file?" });
  await dialog.waitFor();
  assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  if (process.env.MOYAI_UI_CAPTURE_DIR) {
    await fs.mkdir(process.env.MOYAI_UI_CAPTURE_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.MOYAI_UI_CAPTURE_DIR, `bot-memory-${width}-${theme}.png`), fullPage: true });
  }
});

test("bot models clear on configure revocation and reject disabled catalog choices", async t => {
  const { page, state } = await open(t, "bots/bot-one/models");
  state.models.available_models = ["coordinator", "child"];
  await refresh(page);
  await page.getByRole("alert").filter({ hasText: "no longer enabled" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Save models" }).isEnabled(), false);
  state.bot.permissions.can_configure = false;
  await refresh(page);
  await page.getByRole("alert").filter({ hasText: "do not have permission" }).waitFor();
  assert.equal(await page.getByRole("combobox").count(), 0);
  assert.equal(await page.getByRole("link", { name: "Agent models", exact: true }).count(), 0);
  assert.equal(state.writes.length, 0);
});

for (const theme of ["dark", "light"]) for (const width of [1440, 768, 320]) test(`bot models fit at ${width}px in ${theme}`, async t => {
  const { page } = await open(t, "bots/bot-one/models", width, theme);
  const child = page.getByRole("combobox", { name: "New session model", exact: true });
  await child.waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await page.getByRole("navigation", { name: "Bot settings", exact: true }).evaluate(el => el.scrollWidth <= el.clientWidth), true);
  if (process.env.MOYAI_UI_CAPTURE_DIR) {
    await fs.mkdir(process.env.MOYAI_UI_CAPTURE_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.MOYAI_UI_CAPTURE_DIR, `bot-models-${width}-${theme}.png`), fullPage: true });
  }
  await child.click();
  const list = page.getByRole("listbox");
  await list.waitFor();
  const rect = await list.boundingBox();
  assert.ok(rect.x >= 0 && rect.x + rect.width <= width);
  await page.keyboard.press("Escape");
  await list.waitFor({ state: "hidden" });
  await page.waitForFunction(el => el === document.activeElement, await child.elementHandle());
});

test("bot work filters, refreshes, paginates and links to exact sessions", async t => {
  const { page, state } = await open(t, "bots/bot-one/work");
  const list = page.getByRole("list", { name: "Bot work", exact: true });
  await list.getByRole("link", { name: /Choose release color/ }).waitFor();
  assert.equal(await list.getByRole("link", { name: /Choose release color/ }).getAttribute("href"), "#child-chat");
  await page.getByRole("button", { name: "Needs input", exact: true }).click();
  await list.getByRole("link", { name: /Choose release color/ }).waitFor();
  assert.equal(await list.getByRole("link", { name: /Release helper/ }).count(), 0);
  await page.getByRole("button", { name: "Active", exact: true }).click();
  await page.getByRole("heading", { name: "No active work" }).waitFor();
  await page.getByRole("button", { name: "Show all work" }).click();
  state.work.next_cursor = "page-one";
  state.olderWork = { items: [{ ...state.work.items[1], session_id: "older-chat", title: "Earlier work", status: "failed" }], next_cursor: null };
  await page.getByRole("button", { name: "Refresh work" }).click();
  await page.getByRole("button", { name: "Older sessions" }).click();
  await list.getByRole("link", { name: /Earlier work/ }).waitFor();
  assert.equal(await list.getByRole("link", { name: /Choose release color/ }).count(), 0);
  await page.getByRole("button", { name: "Needs input", exact: true }).click();
  await list.getByRole("link", { name: /Choose release color/ }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Newer sessions" }).count(), 0);
  state.work.items[1].status = "idle";
  await page.getByRole("button", { name: "Refresh work" }).click();
  await page.getByRole("heading", { name: "No sessions need input" }).waitFor();
  assert.equal(state.writes.length, 0);
});

test("bot work recovers errors and rejects late content after access loss", async t => {
  const { page, state } = await open(t, "bots/bot-one/work");
  const list = page.getByRole("list", { name: "Bot work", exact: true });
  await list.waitFor();
  state.workError = 503;
  await page.getByRole("button", { name: "Refresh work" }).click();
  await page.getByRole("alert").filter({ hasText: "Work could not be loaded." }).waitFor();
  await list.waitFor();
  state.workError = null;
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.getByRole("alert").waitFor({ state: "hidden" });
  let release;
  state.workGate = new Promise(resolve => { release = resolve; });
  await page.getByRole("button", { name: "Refresh work" }).click();
  state.bot.permissions.can_use = false;
  await refresh(page);
  await page.getByRole("alert").filter({ hasText: "do not have permission" }).waitFor();
  release();
  assert.equal(await list.count(), 0);
  assert.equal(await page.getByRole("link", { name: "Work", exact: true }).count(), 0);
});

test("bot work clears on endpoint denial and keeps cursor recovery reachable", async t => {
  const { page, state } = await open(t, "bots/bot-one/work");
  state.work.next_cursor = "page-one";
  state.olderWork = { items: [], next_cursor: null };
  await page.getByRole("button", { name: "Refresh work" }).click();
  await page.getByRole("button", { name: "Older sessions" }).click();
  state.workError = 404;
  await page.getByRole("button", { name: "Refresh work" }).click();
  await page.getByRole("alert").filter({ hasText: "Work could not be loaded." }).waitFor();
  assert.equal(await page.getByRole("list", { name: "Bot work", exact: true }).count(), 0);
  state.workError = null;
  await page.getByRole("button", { name: "Newest sessions" }).click();
  await page.getByRole("list", { name: "Bot work", exact: true }).getByRole("link", { name: /Choose release color/ }).waitFor();
});

for (const theme of ["dark", "light"]) for (const width of [1440, 768, 320]) test(`bot work fits at ${width}px in ${theme}`, async t => {
  const { page, state } = await open(t, "bots/bot-one/work", width, theme);
  state.work.items[1].title = "Long-session-name-".repeat(20);
  await page.getByRole("button", { name: "Refresh work" }).click();
  await page.getByRole("list", { name: "Bot work", exact: true }).getByRole("link", { name: /Long-session-name/ }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await page.getByRole("navigation", { name: "Bot settings", exact: true }).evaluate(el => el.scrollWidth <= el.clientWidth), true);
  const active = page.getByRole("button", { name: "Active", exact: true });
  await active.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "No active work" }).waitFor();
  await page.waitForFunction(el => el === document.activeElement, await active.elementHandle());
  if (process.env.MOYAI_UI_CAPTURE_DIR) {
    await fs.mkdir(process.env.MOYAI_UI_CAPTURE_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.MOYAI_UI_CAPTURE_DIR, `bot-work-${width}-${theme}.png`), fullPage: true });
  }
});

for (const theme of ["dark", "light"]) for (const width of [1440, 768, 320]) test(`Slack setup and channel dialogs fit at ${width}px in ${theme}`, async t => {
  const { page, state } = await open(t, "bots/bot-one/slack", width, theme);
  await installedSlack(page, state);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await page.getByRole("navigation", { name: "Bot settings", exact: true }).evaluate(el => el.scrollWidth <= el.clientWidth), true);
  if (process.env.MOYAI_UI_CAPTURE_DIR) {
    await fs.mkdir(process.env.MOYAI_UI_CAPTURE_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.MOYAI_UI_CAPTURE_DIR, `bot-slack-${width}-${theme}.png`), fullPage: true });
  }
  await page.getByRole("button", { name: "Select channels", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Select Slack channels" });
  await dialog.getByRole("checkbox", { name: /releases/ }).waitFor();
  assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  const rect = await dialog.boundingBox();
  assert.ok(rect.x >= 0 && rect.x + rect.width <= width);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  const trigger = page.getByRole("button", { name: "Select channels", exact: true });
  // Radix restores focus after the exit animation and focus-scope cleanup.
  await page.waitForFunction(el => el === document.activeElement, await trigger.elementHandle());
  await page.getByRole("button", { name: "View event setup" }).click();
  const events = page.getByRole("dialog", { name: "Enable Slack events" });
  await events.getByRole("textbox", { name: "Request URL", exact: true }).waitFor();
  assert.equal(await events.evaluate(el => el.scrollWidth <= el.clientWidth), true);
});

function automationPreview(definition = {}) {
  return { id: "schedule-one", revision: 1, owner_id: "viewer", legacy_paused: true,
    definition: { name: "Release check", prompt: "Check release readiness.", bot_id: "bot-one", kind: "task", attention_mode: "focused", attention_sources: [], visibility: "private", connection_ids: [], session_id: null,
      triggers: [{ id: "daily", schedule: { frequency: "daily", time: "09:00", weekday: 1, timezone: "UTC", cron: "", run_at: null }, event: null }], max_runs_per_hour: 50, queue_events: false, metadata: {}, self_management: { instructions: false, schedule: false },
      repo_url: "", github_repository_id: null, gitlab_project_id: null, environment_id: "none", plugins: [], model: "", harness: "pydantic-v1", mode: "modal", ...definition },
    native: { state: "paused", sync_state: "ready", last_error: "", generation: 1, source_revision: 1, synced_generation: 1, core: "pydantic-v1" },
    blockers: [], supported: true, capabilities: { update: true, migrate: false, enable: true, pause: true, retire: true, run: false, webhook: false, test_event: false },
  };
}

async function populateAutomation(page, state) {
  state.automations = [automationPreview()];
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("button", { name: "Manage Release check" }).click();
  await page.getByRole("dialog").getByRole("heading", { name: "Release check" }).waitFor();
}

test("bot automation policy saves only an explicit choice and recovers a stale revision", async t => {
  const { page, state } = await open(t, "bots/bot-one/automations");
  const toggle = page.getByRole("switch", { name: "Auto-approve automations" });
  await toggle.waitFor();
  assert.equal(await toggle.isChecked(), false);
  assert.deepEqual(state.policyWrites, []);
  await toggle.focus(); await page.keyboard.press("Space");
  await page.getByText("Auto-approve enabled.", { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('[role="switch"]')?.getAttribute("aria-checked") === "true");
  assert.deepEqual(state.policyWrites, [{ revision: 1, auto_approve: true }]);
  state.bot.revision += 1;
  await toggle.click();
  await page.getByRole("button", { name: "Reload policy" }).waitFor();
  assert.equal(state.autoApprove, true);
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/automation-policy") && response.request().method() === "GET"),
    page.getByRole("button", { name: "Reload policy" }).click(),
  ]);
  await toggle.click();
  await page.getByText("Approval required for new chat changes.", { exact: true }).waitFor();
  assert.equal(state.autoApprove, false);
  assert.deepEqual(state.policyWrites.map(row => row.revision), [1, 2, 3]);
});

test("bot automation policy clears its control after configure access is revoked", async t => {
  const { page, state } = await open(t, "bots/bot-one/automations");
  const toggle = page.getByRole("switch", { name: "Auto-approve automations" });
  await toggle.waitFor();
  state.bot.permissions.can_configure = false;
  await toggle.click();
  await page.getByText("Your access changed. Refresh to check your permissions.").first().waitFor();
  assert.equal(await toggle.count(), 0);
  assert.equal(state.autoApprove, false);
});

test("bot automations create a paused definition using bot authority and shared calendar fields", async t => {
  const { page, state } = await open(t, "bots/bot-one/automations");
  await page.getByRole("button", { name: "Create automation", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name", { exact: true }).fill("Weekday release check");
  await dialog.getByLabel("Instructions", { exact: true }).fill("Summarize release readiness.");
  await dialog.getByLabel("Start date and time (UTC, optional)", { exact: true }).fill("2026-12-02T17:17");
  await dialog.getByLabel("End date and time (UTC, optional)", { exact: true }).fill("2026-12-04T02:17");
  assert.equal(await dialog.getByText("Connected accounts", { exact: true }).count(), 0);
  await dialog.getByRole("button", { name: "Save paused" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(state.automationWrites.length, 1);
  const def = state.automationWrites[0].body.definition;
  assert.equal(def.bot_id, "bot-one"); assert.equal(def.visibility, "private"); assert.equal(def.model, "");
  assert.equal(def.session_id, null); assert.deepEqual(def.connection_ids, []);
  assert.equal(def.triggers[0].schedule.start_at, "2026-12-02T17:17:00.000Z");
  assert.equal(def.triggers[0].schedule.end_at, "2026-12-04T02:17:00.000Z");
  await page.getByRole("heading", { name: "Weekday release check" }).waitFor();
  await page.getByRole("button", { name: "Manage Weekday release check" }).click();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  assert.equal(await dialog.getByLabel("Start date and time (UTC, optional)", { exact: true }).inputValue(), "2026-12-02T17:17");
  assert.equal(await dialog.getByLabel("End date and time (UTC, optional)", { exact: true }).inputValue(), "2026-12-04T02:17");
});

test("bot automations support enable, pause, edit and confirmed remove with revisions", async t => {
  const { page, state } = await open(t, "bots/bot-one/automations");
  await populateAutomation(page, state);
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Enable automation" }).click();
  await dialog.getByRole("button", { name: "Pause", exact: true }).click();
  await dialog.getByRole("button", { name: "Edit", exact: true }).click();
  await dialog.getByLabel("Instructions", { exact: true }).fill("New instructions after review.");
  await dialog.getByRole("button", { name: "Save paused" }).click();
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  assert.equal(state.automationWrites.length, 3);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(state.automationWrites.length, 3);
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  await dialog.getByRole("button", { name: "Remove automation", exact: true }).click();
  await dialog.getByText("Removed", { exact: true }).waitFor();
  assert.deepEqual(state.automationWrites.map(row => row.body.revision), [1, 2, 3, 4]);
});

test("bot automation retries keep request identity and permission loss removes protected content", async t => {
  const { page, state } = await open(t, "bots/bot-one/automations");
  await populateAutomation(page, state);
  const dialog = page.getByRole("dialog");
  state.automationWriteError = 409;
  await dialog.getByRole("button", { name: "Enable automation" }).click();
  await dialog.getByRole("alert").waitFor();
  await dialog.getByRole("button", { name: "Enable automation" }).click();
  await page.waitForTimeout(100);
  assert.equal(state.automationWrites[0].body.request_key, state.automationWrites[1].body.request_key);
  state.automationStatus = 403;
  await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
  await dialog.getByRole("alert").filter({ hasText: "Automation access unavailable." }).waitFor();
  assert.equal(await dialog.getByText("Check release readiness.", { exact: true }).count(), 0);
  assert.equal(await dialog.getByRole("button", { name: "Enable automation" }).count(), 0);
});

for (const theme of ["dark", "light"]) for (const width of [1440, 768, 320]) test(`bot automations fit at ${width}px in ${theme}`, async t => {
  const { page, state } = await open(t, "bots/bot-one/automations", width, theme);
  await populateAutomation(page, state);
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Edit", exact: true }).click();
  await dialog.getByLabel("Name", { exact: true }).fill("Release-check-".repeat(7));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
  const box = await dialog.boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= width + 1);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.getByRole("searchbox", { name: "Search bot automations" }).fill("no match");
  await page.getByRole("heading", { name: "No matching automations" }).waitFor();
  await page.getByRole("button", { name: "Clear search" }).click();
  await page.getByRole("button", { name: "Manage Release check" }).waitFor();
});

test("Bot usage preserves an exact limit draft, fences stale writes, and clears financial access", async t => {
  const { page, state } = await open(t, "bots/bot-one/usage");
  const field = page.getByRole("textbox", { name: "Limit in USD", exact: true });
  await field.fill("0.123456");
  state.bot.revision += 1;
  await refresh(page);
  await page.getByRole("button", { name: "Load latest limit" }).waitFor();
  assert.equal(await field.inputValue(), "0.123456");
  assert.equal(await page.getByRole("button", { name: "Save limit" }).isEnabled(), false);
  await page.getByRole("button", { name: "Load latest limit" }).click();
  await field.fill("0");
  await field.press("Enter");
  await page.getByText("Saved", { exact: true }).waitFor();
  assert.deepEqual(state.writes, [{ revision: 2, limit_usd: "0" }]);
  state.usageError = 404;
  await refresh(page);
  await page.getByText("Financial access unavailable.").waitFor();
  assert.equal(await field.count(), 0);
  assert.equal(await page.getByText("$1.25", { exact: true }).count(), 0);
});

test("Bot usage rejects invalid amounts, shows unknown prices, and cannot restore a departed page", async t => {
  const { page, state } = await open(t, "bots/bot-one/usage");
  const field = page.getByRole("textbox", { name: "Limit in USD", exact: true });
  await field.fill("1e9");
  assert.equal(await page.getByRole("button", { name: "Save limit" }).isEnabled(), false);
  await field.fill("");
  await page.getByRole("button", { name: "Save limit" }).click();
  await page.getByText("Saved", { exact: true }).waitFor();
  assert.equal(state.writes[0].limit_usd, null);
  state.usage.total.cost_usd_exact = null;
  state.usage.total.pricing_status = "unpriced";
  state.usage.state = "awaiting_prices";
  state.usage.unsettled_requests = 2;
  await page.getByRole("button", { name: "Refresh usage" }).click();
  await page.getByText("Not priced", { exact: true }).waitFor();
  await page.getByText("Waiting for prices", { exact: true }).waitFor();
  let release;
  state.usageGate = new Promise(resolve => { release = resolve; });
  await page.getByRole("button", { name: "Refresh usage" }).click();
  await page.getByRole("link", { name: "General", exact: true }).click();
  release();
  await page.getByRole("heading", { name: "General", exact: true }).waitFor();
  assert.equal(await field.count(), 0);
});

test("Shared configuration alone cannot render the bot financial page", async t => {
  const { page, state } = await open(t);
  state.bot.can_manage_usage = false;
  state.bot.owner_id = "another-person";
  await refresh(page);
  await page.waitForFunction(() => !document.querySelector('a[href$="/usage"]'));
  await page.goto(fixture.base + "/#bots/bot-one/usage");
  await page.getByText("Only this bot’s creator and administrators can view usage or manage limits.").waitFor();
  assert.equal(await page.getByRole("textbox", { name: "Limit in USD" }).count(), 0);
});

for (const theme of ["dark", "light"]) for (const width of [1440, 768, 320]) {
  test(`Bot usage is readable and keyboard accessible at ${width}px in ${theme}`, async t => {
    const { page } = await open(t, "bots/bot-one/usage", width, theme);
    const field = page.getByRole("textbox", { name: "Limit in USD", exact: true });
    await field.waitFor();
    await field.focus();
    await field.press("Tab");
    assert.equal(await page.getByRole("button", { name: "Save limit" }).evaluate(el => el === document.activeElement), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.getByText("$1.25", { exact: true }).waitFor();
    assert.equal(await field.evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= (innerWidth < 768 ? 16 : 13)), true);
  });
}

for (const theme of ["dark", "light"]) for (const width of [1440, 768, 320]) {
  test(`Bot secrets keep values hidden and support keyboard replacement at ${width}px in ${theme}`, async t => {
    const { page, state } = await open(t, "bots/bot-one/secrets", width, theme);
    await page.getByRole("button", { name: "Add secret", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Key", { exact: true }).fill("RELEASE_API_KEY");
    await dialog.getByLabel("Value", { exact: true }).fill("synthetic-ui-secret");
    assert.equal(await dialog.getByLabel("Value", { exact: true }).getAttribute("type"), "password");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await dialog.getByLabel("Value", { exact: true }).press("Enter");
    await dialog.waitFor({ state: "hidden" });
    await page.getByText("Value hidden · Available").waitFor();
    assert.equal(state.secretWrites[0].body.value, "synthetic-ui-secret");
    assert.ok(!(await page.locator("body").innerText()).includes("synthetic-ui-secret"));
    await page.getByRole("button", { name: "Replace RELEASE_API_KEY", exact: true }).click();
    assert.equal(await page.getByLabel("Replacement value").inputValue(), "");
    await page.getByLabel("Replacement value").fill("synthetic-replacement");
    await page.getByRole("button", { name: "Replace value", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(state.secretWrites[1].body.revision, 1);
    await page.getByRole("button", { name: "Remove RELEASE_API_KEY", exact: true }).click();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(state.secretWrites.length, 2);
    await page.getByRole("button", { name: "Remove RELEASE_API_KEY", exact: true }).click();
    await page.getByRole("button", { name: "Remove secret", exact: true }).click();
    await page.getByRole("heading", { name: "No bot secrets yet" }).waitFor();
    assert.equal(state.secretWrites[2].body.revision, 2);
  });
}

test("Bot secret dialogs clear values after revoked configuration access", async t => {
  const { page, state } = await open(t, "bots/bot-one/secrets");
  await page.getByRole("button", { name: "Add secret", exact: true }).click();
  await page.getByLabel("Key", { exact: true }).fill("RELEASE_API_KEY");
  await page.getByLabel("Value", { exact: true }).fill("synthetic-unsaved-value");
  state.bot.permissions.can_configure = false;
  await refresh(page);
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(state.secretWrites.length, 0);
  assert.equal(await page.getByLabel("Value", { exact: true }).count(), 0);
});

test("Bot secret removal retains the reviewed revision across a background refresh", async t => {
  const { page, state } = await open(t, "bots/bot-one/secrets");
  state.secrets = [{ id: "secret-one", key: "RELEASE_API_KEY", revision: 1, created_at: "2026-11-30T12:00:00Z", status: "active" }];
  await refresh(page);
  await page.getByRole("button", { name: "Remove RELEASE_API_KEY", exact: true }).click();
  state.bot.revision = 2;
  await refresh(page);
  await page.getByRole("button", { name: "Remove secret", exact: true }).click();
  await page.getByRole("alert").getByText("This bot changed. Reload before saving.").waitFor();
  assert.equal(state.secretWrites[0].body.bot_revision, 1);
  assert.equal(state.secrets.length, 1);
});

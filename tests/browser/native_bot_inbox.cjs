// Real React UI with synthetic APIs. This supplements the actual application proof.
const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); await fixture?.close(); });

const kinds = ["decision", "permission", "review_pr", "merge_pr", "report", "fyi"];
function items() {
  return kinds.map((kind, index) => ({
    id: `notice:${index}`, kind, bot_id: "bot-one", bot_name: "Release helper", session_id: `source-${index}`,
    session_title: `Source ${index}`, turn_id: null, title: `Item ${kind}`, summary: `Evidence for ${kind}.`,
    url: kind.endsWith("_pr") ? `https://github.com/example/release/pull/${index}` : null,
    created_at: "2026-11-30T12:00:00Z", state: "open", revision: 0, snoozed_until: null,
  }));
}
async function open(t, route = "bots/inbox", width = 1440, theme = "dark") {
  fixture.reset();
  const state = {
    items: items(), writes: [], reads: [], next: null, error: 0, writeError: 0,
    bot: { id: "bot-one", owner_id: "viewer", name: "Release helper", description: "Follow releases.", avatar: "moyai",
      state: "active", revision: 1, shared: false, can_archive: true, can_manage_usage: true, can_delete: true,
      permissions: { can_use: true, can_configure: true, can_share: true },
      created_at: "2026-11-28T20:00:00Z", updated_at: "2026-11-28T20:00:00Z" },
  };
  const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
  t.after(() => page.close());
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(value => localStorage.setItem("moyai-appearance", value), theme);
  await page.route(/\/api\/bots(?:\/|$|\?)/, async request => {
    const url = new URL(request.request().url());
    if (url.pathname.includes("/inbox")) return inbox(request);
    return request.fulfill({ json: url.pathname === "/api/bots" ? { items: [state.bot] } : state.bot });
  });
  async function inbox(request) {
    const url = new URL(request.request().url());
    if (request.request().method() === "PUT") {
      const body = request.request().postDataJSON();
      state.writes.push({ path: url.pathname, body });
      if (state.writeGate) await state.writeGate;
      if (state.writeError) return request.fulfill({ status: state.writeError, json: { detail: "Item changed. Refresh it." } });
      const item = state.items.find(item => item.id === decodeURIComponent(url.pathname.split("/").at(-1)));
      assert.equal(body.revision, item.revision);
      Object.assign(item, body, { revision: item.revision + 1 });
      return request.fulfill({ json: { id: item.id, state: item.state, revision: item.revision, snoozed_until: item.snoozed_until } });
    }
    state.reads.push(Object.fromEntries(url.searchParams));
    if (state.error) return request.fulfill({ status: state.error, json: { detail: "Inbox unavailable." } });
    const view = url.searchParams.get("view");
    const value = { items: structuredClone(url.searchParams.get("before") ? state.older : state.items)
      .filter(item => view === "all" || (view === "closed"
        ? ["answered", "expired", "cancelled"].includes(item.question_state)
        : !["answered", "expired", "cancelled"].includes(item.question_state) && item.state === view)), next_cursor: state.next };
    if (state.gate) await state.gate;
    return request.fulfill({ json: value });
  }
  await page.route(/\/api\/bot-inbox(?:\?|$)/, inbox);
  await page.goto(`${fixture.base}/#${route}`);
  await page.getByRole("heading", { name: "Needs you", exact: true }).waitFor();
  await page.getByRole("article", { name: "Item decision", exact: true }).waitFor();
  return { page, state };
}

test("inbox shows all kinds, exact chat and provider destinations with personal actions", async t => {
  const { page, state } = await open(t);
  assert.equal(await page.getByRole("article").count(), 6);
  for (const [index, kind] of kinds.entries()) {
    const row = page.getByRole("article", { name: `Item ${kind}`, exact: true });
    assert.equal(await row.getByRole("link", { name: index < 2 ? "Respond in chat" : "Open conversation", exact: true }).getAttribute("href"), `#source-${index}`);
    if (kind.endsWith("_pr")) {
      assert.equal(await row.getByRole("link", { name: "View PR" }).getAttribute("href"), `https://github.com/example/release/pull/${index}`);
      await row.getByText("Check current PR status and checks at the provider.", { exact: false }).waitFor();
    }
  }
  await page.getByText("Snooze and dismiss apply only to your inbox.", { exact: false }).waitFor();
  assert.deepEqual(state.writes, []);
});

test("closed questions retain their reason and open the original conversation", async t => {
  const { page, state } = await open(t);
  state.items = [{ ...state.items[0], id: "question:old-turn", title: "Saved question",
    question_state: "cancelled", question_reason: "This question is no longer active because the bot's chat was restarted." }];
  await page.getByRole("button", { name: "Closed requests", exact: true }).click();
  const item = page.getByRole("article", { name: "Saved question", exact: true });
  await item.getByRole("status").filter({ hasText: "restarted" }).waitFor();
  assert.equal(await item.getByRole("link", { name: "Open conversation", exact: true }).getAttribute("href"), "#source-0");
  assert.equal(await item.getByRole("link", { name: "Respond in chat", exact: true }).count(), 0);
  assert.ok(page.url().endsWith("#bots/inbox?view=closed"));
  await item.getByRole("button", { name: "Dismiss", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Dismissed for you." }).waitFor();
  await item.getByRole("status").filter({ hasText: "restarted" }).waitFor();
  assert.deepEqual(state.writes.map(write => write.body.state), ["dismissed"]);
});

for (const [kind, label, destination] of [
  ["schedule", "Review schedule proposal", "automations"],
  ["peer_request", "Review connection proposal", "access"],
]) test(`${kind} permission requests link to administration and dismiss cannot resolve them`, async t => {
  const { page, state } = await open(t);
  state.items = [{ ...state.items[1], title: "Schedule proposal",
    configuration_proposal: { kind, id: "a".repeat(64), bot_id: "bot-one", state: "pending", reason: "Waiting for someone with Can configure." } }];
  await page.getByRole("button", { name: "Refresh inbox", exact: true }).click();
  const item = page.getByRole("article", { name: "Schedule proposal", exact: true });
  assert.equal(await item.getByRole("link", { name: label }).getAttribute("href"), `#bots/bot-one/${destination}`);
  assert.equal(await item.getByRole("link", { name: "Respond in chat" }).count(), 0);
  await item.getByRole("button", { name: "Dismiss", exact: true }).click();
  assert.equal(state.writes[0].body.state, "dismissed");
  assert.equal(state.items[0].configuration_proposal.state, "pending");
});

test("snooze, dismiss and reopen preserve revisions and filter URLs", async t => {
  const { page, state } = await open(t);
  const row = () => page.getByRole("article", { name: "Item decision", exact: true });
  await row().getByRole("button", { name: "Snooze 1 day" }).click();
  await row().waitFor({ state: "detached" });
  assert.equal(state.writes[0].body.state, "snoozed");
  assert.ok(Date.parse(state.writes[0].body.snoozed_until) > Date.now() + 86000000);
  assert.equal(await page.evaluate(() => document.activeElement.tagName), "H1");
  await page.getByRole("button", { name: "Snoozed", exact: true }).click();
  await row().waitFor();
  assert.ok(page.url().endsWith("#bots/inbox?view=snoozed"));
  await row().getByRole("button", { name: "Dismiss", exact: true }).click();
  await row().waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Dismissed", exact: true }).click();
  await row().getByRole("button", { name: "Reopen", exact: true }).click();
  await row().waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await row().waitFor();
  assert.deepEqual(state.writes.map(write => write.body.revision), [0, 1, 2]);
  assert.ok(state.writes.every(write => decodeURIComponent(write.path) === "/api/bots/bot-one/inbox/notice:0"));
});

test("inbox conflict refreshes without silently retrying a write", async t => {
  const { page, state } = await open(t);
  state.writeError = 409;
  state.items[0].revision = 3;
  const count = state.reads.length;
  await page.getByRole("article", { name: "Item decision", exact: true }).getByRole("button", { name: "Dismiss", exact: true }).click();
  await page.getByRole("alert").getByText("Item changed. Refresh it.").waitFor();
  await page.waitForFunction(() => document.querySelectorAll("article").length === 6);
  assert.equal(state.writes.length, 1);
  assert.ok(state.reads.length > count);
  state.writeError = 0;
  await page.getByRole("article", { name: "Item decision", exact: true }).getByRole("button", { name: "Dismiss", exact: true }).click();
  await page.getByRole("article", { name: "Item decision", exact: true }).waitFor({ state: "detached" });
  assert.equal(state.writes[1].body.revision, 3);
});

test("inbox pagination and filters restore through browser history", async t => {
  const { page, state } = await open(t);
  state.next = "notice:older";
  state.older = [{ ...items()[4], id: "notice:old", title: "Earlier report" }];
  await page.getByRole("button", { name: "Refresh inbox" }).click();
  await page.getByRole("link", { name: "Older items" }).click();
  await page.getByRole("article", { name: "Earlier report" }).waitFor();
  assert.match(page.url(), /before=notice%3Aolder$/);
  await page.goBack();
  await page.getByRole("article", { name: "Item decision", exact: true }).waitFor();
  assert.equal(state.reads.at(-1).before, undefined);
  state.items = [];
  await page.getByRole("button", { name: "Refresh inbox" }).click();
  await page.getByRole("heading", { name: "Nothing needs you here" }).waitFor();
});

test("inbox clears protected content on access loss and recovers on retry", async t => {
  const { page, state } = await open(t);
  state.error = 403;
  await page.getByRole("button", { name: "Refresh inbox" }).click();
  await page.getByRole("alert").getByText("Inbox unavailable.").waitFor();
  assert.equal(await page.getByRole("article").count(), 0);
  state.error = 0;
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByRole("article", { name: "Item decision", exact: true }).waitFor();
});

test("late inbox reads cannot restore a departed page", async t => {
  const { page, state } = await open(t);
  let release;
  state.gate = new Promise(resolve => { release = resolve; });
  await page.getByRole("button", { name: "Refresh inbox" }).click();
  await page.getByRole("link", { name: "All bots", exact: true }).click();
  await page.getByRole("heading", { name: "Bots", exact: true }).waitFor();
  release();
  await page.waitForTimeout(150);
  assert.equal(await page.getByRole("article").count(), 0);
});

test("per-bot inbox supports query routes and clears on lost use and configure permission", async t => {
  const { page, state } = await open(t, "bots/bot-one/inbox");
  await page.getByRole("button", { name: "All", exact: true }).click();
  assert.ok(page.url().endsWith("#bots/bot-one/inbox?view=all"));
  assert.equal(await page.getByRole("heading", { name: "General", exact: true }).count(), 0);
  state.bot.permissions.can_use = state.bot.permissions.can_configure = false;
  await page.reload();
  await page.getByRole("alert").getByText("You do not have permission to read this bot’s inbox.").waitFor();
  assert.equal(await page.getByRole("article").count(), 0);
});

test("configure-only inbox shows its proposal without exposing a chat action", async t => {
  const { page, state } = await open(t, "bots/bot-one/inbox");
  state.bot.permissions.can_use = state.bot.permissions.can_share = false;
  state.items = [{ ...state.items[1], title: "Bot connection proposal",
    configuration_proposal: { kind: "peer_request", id: "a".repeat(64), bot_id: "bot-one",
      state: "pending", reason: "Waiting for source disclosure consent." } }];
  await page.reload();
  const row = page.getByRole("article", { name: "Bot connection proposal", exact: true });
  assert.equal(await row.getByRole("link", { name: "Review connection proposal" }).getAttribute("href"), "#bots/bot-one/access");
  assert.equal(await page.getByRole("link", { name: "Chat", exact: true }).count(), 0);
  assert.equal(await row.getByRole("link", { name: "Respond in chat", exact: true }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "Needs you", exact: true }).count(), 1);
});

for (const theme of ["dark", "light"]) for (const width of [1440, 768, 320]) {
  test(`inbox wraps and keeps keyboard actions reachable at ${width}px in ${theme}`, async t => {
    const { page, state } = await open(t, "bots/inbox", width, theme);
    state.items[0].title = "Long title " + "abcdefghijklmnop".repeat(12);
    state.items[0].summary = "Long evidence " + "abcdefghijklmnop".repeat(35);
    await page.getByRole("button", { name: "Refresh inbox" }).click();
    await page.getByRole("heading", { name: state.items[0].title }).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await page.locator(".bot-inbox").evaluate(element => element.scrollWidth <= element.clientWidth));
    const button = page.getByRole("article").first().getByRole("button", { name: "Dismiss", exact: true });
    await button.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: state.items[0].title }).waitFor({ state: "detached" });
    assert.equal(state.writes.length, 1);
    await page.getByRole("button", { name: "Dismissed", exact: true }).click();
    await page.getByRole("button", { name: "Reopen", exact: true }).waitFor();
  });
}

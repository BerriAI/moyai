// Real React controls with synthetic APIs; provider/runtime proof is separate.
const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); await fixture?.close(); });

async function open(t, { width = 1440, theme = "dark", incoming = false } = {}) {
  fixture.reset();
  const bot = { id: "source-bot", owner_id: "viewer", name: "Release coordinator", description: "",
    avatar: "moyai", state: "active", revision: 4, shared: true, can_archive: true, can_manage_usage: true, can_delete: true,
    permissions: { can_use: true, can_configure: true, can_share: true }, created_at: "2026-11-30", updated_at: "2026-11-30" };
  const peer = { id: "grant-one", source_bot_id: bot.id, source_name: bot.name, target_bot_id: "target-bot",
    target_name: "Release specialist", revision: 1, state: "available", can_revoke: true };
  const state = { bot, writes: [], status: 200, writeError: 0, peer,
    peers: { bot_id: bot.id, revision: bot.revision, outgoing: [], incoming: incoming ? [peer] : [],
      choices: [{ id: peer.target_bot_id, name: peer.target_name, avatar: "code", revision: 8 }],
      choices_truncated: false, can_add: !incoming } };
  const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
  t.after(() => page.close());
  const errors = []; page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(value => localStorage.setItem("moyai-appearance", value), theme);
  await page.route(/\/api\/bots(?:\/|$|\?)/, async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (path.endsWith("/peer-access-requests") || path.endsWith("/peer-requests")) return route.fulfill({ json: { items: [], next_cursor: null, total: 0 } });
    if (path.includes("/peers")) {
      if (state.status !== 200) return route.fulfill({ status: state.status, json: { detail: "Bot access unavailable." } });
      if (req.method() !== "GET") {
        state.writes.push(req.postDataJSON());
        if (state.writeError) return route.fulfill({ status: state.writeError, json: { detail: "A bot changed. Review access again." } });
        bot.revision++; state.peers.revision++;
        if (path.endsWith("/revoke")) {
          state.peers.outgoing = []; state.peers.incoming = [];
          return route.fulfill({ json: { id: peer.id, revision: 2, revoked: true } });
        }
        state.peers.outgoing = [peer]; state.peers.choices = [];
        return route.fulfill({ json: peer });
      }
      const result = structuredClone(state.peers);
      result.choices = result.choices.filter(row => row.name.toLowerCase().includes((url.searchParams.get("query") || "").toLowerCase()));
      return route.fulfill({ json: result });
    }
    if (path.endsWith("/connections")) return route.fulfill({ json: { bot_id: bot.id, revision: bot.revision, items: [], can_add: false } });
    if (path.endsWith("/sharing")) return route.fulfill({ json: { bot_id: bot.id, revision: bot.revision, members: [], exposure: [], member_lookup: "email" } });
    if (path.endsWith("/access-requests")) return route.fulfill({ json: { items: [], total: 0, next_cursor: null } });
    if (path === `/api/bots/${bot.id}`) return route.fulfill({ json: bot });
    return route.fallback();
  });
  await page.goto(fixture.base + `/#bots/${bot.id}/${incoming ? "sharing" : "access"}`);
  await page.getByRole("region", { name: incoming ? "Bots with access" : "Your bots" }).waitFor();
  return { page, state };
}

async function selectPeer(page) {
  await page.getByRole("button", { name: "Add bot", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox", { name: "Bot to access" }).click();
  await page.getByRole("option", { name: "Release specialist" }).click();
  return dialog;
}

for (const width of [320, 768, 1440]) for (const theme of ["dark", "light"]) {
  test(`reviewed bot grant at ${width}px in ${theme}`, async t => {
    const { page, state } = await open(t, { width, theme });
    const dialog = await selectPeer(page);
    const submit = dialog.getByRole("button", { name: "Grant bot access" });
    assert.equal(await submit.isEnabled(), false);
    await dialog.getByRole("checkbox").check();
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.equal(await dialog.evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
    await submit.click();
    await page.getByRole("button", { name: "Remove bot access" }).waitFor();
    assert.deepEqual(state.writes, [{ revision: 4, target_bot_id: "target-bot", target_revision: 8, acknowledge_audience: true }]);
  });
}

test("bot choice search recovers from no matches and a conflict preserves the review", async t => {
  const { page, state } = await open(t);
  await page.getByRole("button", { name: "Add bot", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Find your bots").fill("no matching bot");
  await dialog.getByText(/No matching bots are available/).waitFor();
  await dialog.getByLabel("Find your bots").fill("Release");
  await dialog.getByRole("combobox").click();
  await page.getByRole("option", { name: "Release specialist" }).click();
  await dialog.getByRole("checkbox").check();
  state.writeError = 409;
  await dialog.getByRole("button", { name: "Grant bot access" }).click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(await dialog.getByRole("checkbox").isChecked(), true);
  assert.equal(state.writes.length, 1);
});

test("target sharing can revoke incoming access without a source grant button", async t => {
  const { page, state } = await open(t, { incoming: true });
  assert.equal(await page.getByRole("button", { name: "Add bot", exact: true }).count(), 0);
  await page.getByRole("button", { name: "Remove bot access" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove access", exact: true }).click();
  await page.getByText("No other bots have access.", { exact: true }).waitFor();
  assert.deepEqual(state.writes, [{ revision: 1 }]);
});

test("lost peer permissions clear choices and disable the open grant", async t => {
  const { page, state } = await open(t);
  const dialog = await selectPeer(page);
  state.status = 403;
  await dialog.getByLabel("Find your bots").fill("Release");
  await dialog.getByText("Bot access unavailable.", { exact: true }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Grant bot access" }).isEnabled(), false);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(state.writes.length, 0);
});

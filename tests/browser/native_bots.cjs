// Supplementary UI races with synthetic APIs. Actual-app proof is recorded separately.
const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); await fixture?.close(); });

async function open(t, route = "bots/bot-one/general", width = 1440) {
  fixture.reset();
  const state = {
    status: 200, writes: [], instructions: "Ask before publishing.",
    bot: {
      id: "bot-one", owner_id: "viewer", name: "Release helper", description: "Follow releases.", avatar: "moyai",
      state: "active", revision: 1, shared: false, can_archive: true,
      permissions: { can_use: true, can_configure: true, can_share: true },
      created_at: "2026-11-28T20:00:00Z", updated_at: "2026-11-28T20:00:00Z",
    },
  };
  const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
  t.after(() => page.close());
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route(/\/api\/bots(?:\/|$|\?)/, async request => {
    const url = new URL(request.request().url()), method = request.request().method();
    const json = (data, status = state.status) => request.fulfill({ status, json: data });
    if (state.status !== 200) return json({ detail: state.status === 403 ? "Access removed." : "Temporarily unavailable." });
    if (method !== "GET") {
      state.writes.push(request.request().postDataJSON());
      const edit = state.writes.at(-1);
      if (edit.revision !== state.bot.revision) return json({ detail: "This bot changed. Refresh it before saving." }, 409);
      state.instructions = edit.instructions;
      state.bot = { ...state.bot, name: edit.name, description: edit.description, avatar: edit.avatar, revision: state.bot.revision + 1 };
    }
    if (url.pathname === "/api/bots") return json({ items: [state.bot] });
    if (url.pathname.endsWith("/settings")) return json({ bot: state.bot, instructions: state.instructions, creator_name: "Alex Example" });
    if (url.pathname.endsWith("/sharing")) return json({ bot_id: state.bot.id, revision: state.bot.revision, exposure: ["Existing history is shared."], members: [] });
    return json(state.bot);
  });
  await page.goto(fixture.base + "/#" + route);
  await page.getByRole("heading", { name: route === "bots" ? "Bots" : "General", exact: true }).waitFor();
  return { page, state };
}

async function refresh(page) {
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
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
  assert.equal(await page.getByRole("link", { name: "Sharing", exact: true }).count(), 0);
  await page.goto(fixture.base + "/#bots/bot-one/sharing");
  await page.getByRole("alert").filter({ hasText: "do not have permission" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Add person" }).count(), 0);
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

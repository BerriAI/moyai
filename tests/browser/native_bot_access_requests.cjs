// Actual React + generated client with synthetic APIs. Live application proof is separate.
const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
let fixture, browser;
const botId = "11111111-1111-4111-8111-111111111111";
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); await fixture?.close(); });

async function open(t, { reviewer = false, inventory = false, width = 1440, theme = "dark" } = {}) {
  fixture.reset();
  const bot = { id: botId, owner_id: inventory ? "viewer" : "owner", name: "Private release helper",
    description: "Private purpose", avatar: "moyai", state: "active", revision: 7, shared: true,
    permissions: { can_use: false, can_configure: false, can_share: true }, can_archive: false,
    can_manage_usage: false, can_delete: false, created_at: "2026-11-30", updated_at: "2026-11-30" };
  const item = { id: "22222222-2222-4222-8222-222222222222", bot_id: botId, bot_name: bot.name, bot_revision: 7,
    requester_id: "requester", requester_name: "Release reviewer", requester_username: "reviewer@example.test",
    reason: "Please share the release checklist.", revision: 3, created_at: "2026-11-30T12:00:00Z" };
  const state = { requester: { state: "not_requested", revision: 0 }, items: [item], writes: [], readError: 0, writeError: 0, bot };
  const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
  t.after(() => page.close());
  const errors = []; page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(value => localStorage.setItem("moyai-appearance", value), theme);
  await page.route(/\/api\/bot-access-requests(?:\?|$)/, route => route.fulfill({ json: { items: state.items, next_cursor: null, total: state.items.length } }));
  await page.route(/\/api\/bots(?:\/|$|\?)/, async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (path.endsWith("/peer-access-requests")) return route.fulfill({ json: { items: [], next_cursor: null, total: 0 } });
    if (path.endsWith("/peers")) return route.fulfill({ json: { bot_id: bot.id, revision: bot.revision, outgoing: [], incoming: [], choices: [], choices_truncated: false, can_add: false } });
    if (path.endsWith("/access-request")) {
      if (req.method() === "PUT") {
        state.writes.push(req.postDataJSON());
        if (state.writeError) return route.fulfill({ status: state.writeError, json: { detail: "Request changed. Refresh before continuing." } });
        state.requester = { revision: state.requester.revision + 1,
          state: req.postDataJSON().action === "cancel" ? "cancelled" : "pending" };
      }
      return route.fulfill({ json: state.requester });
    }
    if (path.includes("/access-requests")) {
      if (state.readError) return route.fulfill({ status: state.readError, json: { detail: "Access unavailable." } });
      if (req.method() === "PUT") {
        state.writes.push(req.postDataJSON());
        if (state.writeError) return route.fulfill({ status: state.writeError, json: { detail: "Request changed. Refresh before continuing." } });
        const item = state.items[0]; state.items = [];
        return route.fulfill({ json: { id: item.id, revision: item.revision + 1,
          state: req.postDataJSON().action === "approve" ? "approved" : "declined" } });
      }
      return route.fulfill({ json: { items: state.items, next_cursor: null, total: state.items.length } });
    }
    if (!reviewer && !inventory) return route.fulfill({ status: 404, json: { detail: "Bot not found." } });
    if (path.endsWith("/sharing")) return route.fulfill({ json: { bot_id: botId, revision: 7, member_lookup: "email",
      members: [], exposure: ["Existing conversation and granted resources are included."] } });
    return route.fulfill({ json: path === "/api/bots" ? { items: [bot] } : bot });
  });
  await page.goto(fixture.base + (inventory ? "/#bots" : `/#bots/${botId}/${reviewer ? "sharing" : "chat"}`));
  await page.getByRole("heading", { name: inventory ? "Bots" : reviewer ? "Who can use" : "Request bot access", exact: true }).waitFor();
  return { page, state };
}

test("private requester screen sends only its own request and supports cancellation", async t => {
  const { page, state } = await open(t);
  assert.equal((await page.locator("body").innerText()).includes("Private release helper"), false);
  await page.getByLabel("Note for the reviewer (optional)").fill("Please share the checklist.");
  await page.getByRole("button", { name: "Request access", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Request recorded" }).waitFor();
  assert.deepEqual(state.writes, [{ revision: 0, action: "request", reason: "Please share the checklist." }]);
  await page.getByRole("button", { name: "Cancel request", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Your request was cancelled" }).waitFor();
  assert.deepEqual(state.writes[1], { revision: 1, action: "cancel" });
});

test("failed submission keeps the note and does not retry a write", async t => {
  const { page, state } = await open(t);
  state.writeError = 409;
  await page.getByLabel("Note for the reviewer (optional)").fill("Keep this draft");
  await page.getByRole("button", { name: "Request access", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Request changed" }).waitFor();
  assert.equal(await page.getByLabel("Note for the reviewer (optional)").inputValue(), "Keep this draft");
  assert.equal(state.writes.length, 1);
});

test("creator sees an administrative notification and a link to review", async t => {
  const { page } = await open(t, { inventory: true });
  await page.getByRole("status").filter({ hasText: "1 pending access request" }).waitFor();
  await page.getByRole("link", { name: "Review requests", exact: true }).click();
  await page.getByRole("heading", { name: "Bot access requests", exact: true }).waitFor();
  await page.getByText("reviewer@example.test", { exact: true }).waitFor();
});

test("share-only review requires history consent and grants only Can use", async t => {
  const { page, state } = await open(t, { reviewer: true });
  assert.equal(await page.getByRole("link", { name: "Chat", exact: true }).count(), 0);
  await page.getByRole("button", { name: "Review request from Release reviewer", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Grant Can use?" });
  const grant = dialog.getByRole("button", { name: "Grant Can use", exact: true });
  assert.equal(await grant.isEnabled(), false);
  await dialog.getByRole("checkbox").check();
  await grant.click();
  await dialog.waitFor({ state: "detached" });
  await page.getByText("No pending access requests.", { exact: true }).waitFor();
  assert.deepEqual(state.writes, [{ revision: 3, bot_revision: 7, action: "approve", acknowledge_history: true }]);
});

test("revocation clears the pending requester and closes the review dialog", async t => {
  const { page, state } = await open(t, { reviewer: true });
  await page.getByRole("button", { name: "Review request from Release reviewer", exact: true }).click();
  state.readError = 403;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByRole("dialog").waitFor({ state: "detached" });
  assert.equal(await page.getByText("reviewer@example.test", { exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Grant Can use" }).count(), 0);
});

test("a changed request disables an open approval until the reviewer reloads it", async t => {
  const { page, state } = await open(t, { reviewer: true });
  await page.getByRole("button", { name: "Review request from Release reviewer", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("checkbox").check();
  state.items[0].revision++;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await dialog.getByRole("alert").filter({ hasText: "This request or bot changed" }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Grant Can use", exact: true }).isEnabled(), false);
  assert.equal(state.writes.length, 0);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Review request from Release reviewer", exact: true }).waitFor();
});

test("declining is separate from approval and sends no history grant", async t => {
  const { page, state } = await open(t, { reviewer: true });
  await page.getByRole("button", { name: "Decline request from Release reviewer", exact: true }).click();
  await page.getByText("No pending access requests.", { exact: true }).waitFor();
  assert.deepEqual(state.writes, [{ revision: 3, bot_revision: 7, action: "decline" }]);
});

test("a share-only requester sees who must review instead of self-approval controls", async t => {
  const { page, state } = await open(t, { reviewer: true });
  state.items[0].requester_id = "viewer";
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByText("Another person with Can share must review your request.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Review request from Release reviewer", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Decline request from Release reviewer", exact: true }).count(), 0);
});

for (const width of [1440, 768, 320]) for (const theme of ["dark", "light"]) {
  test(`access request review at ${width}px in ${theme}`, async t => {
    const { page, state } = await open(t, { reviewer: true, width, theme });
    state.items[0].reason = "A-long-unbroken-review-note-".repeat(20);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.getByText(state.items[0].reason, { exact: true }).waitFor();
    await page.getByRole("button", { name: "Review request from Release reviewer", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const box = await dialog.boundingBox();
    assert.ok(box.x >= -1 && box.x + box.width <= width + 1);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Escape");
    await dialog.waitFor({ state: "detached" });
  });
}

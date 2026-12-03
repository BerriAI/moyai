// Real React and generated API client; live model proof is recorded separately.
const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
const sourceId = "11111111-1111-4111-8111-111111111111";
const targetId = "22222222-2222-4222-8222-222222222222";
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); await fixture?.close(); });

async function open(t, { review = false, inventory = false, proposals = false, width = 1440, theme = "dark" } = {}) {
  fixture.reset();
  const bot = { id: review ? targetId : sourceId, owner_id: "viewer", name: review ? "Private specialist" : "Release coordinator",
    description: "", avatar: "moyai", state: "active", revision: 4, shared: true, can_archive: true, can_manage_usage: true, can_delete: true,
    permissions: { can_use: !review, can_configure: !review, can_share: true }, created_at: "2026-11-30", updated_at: "2026-11-30" };
  const item = { id: "33333333-3333-4333-8333-333333333333", source_bot_id: sourceId, source_name: "Release coordinator",
    source_revision: 4, target_bot_id: targetId, target_name: "Private specialist", target_revision: 9,
    requester_id: "requester", requester_name: "Source owner", requester_username: "owner@example.test",
    source_user_count: 3, source_bot_count: 1, revision: 2, reason: "Please help with releases.", created_at: "2026-11-30" };
  const state = { bot, items: review || inventory ? [item] : [], sent: [], receipt: { target_bot_id: targetId, state: "not_requested", revision: 0 },
    writes: [], reads: [], writeError: 0, readError: 0, proposalError: 0, proposalWrites: [],
    proposals: proposals ? [{ id: "a".repeat(64), bot_id: sourceId, state: "pending",
      reason: "Waiting for source-side consent from someone with Can configure.",
      request: { target_bot_id: targetId, action: "request", reason: "Please help with releases." },
      request_revision: 0, bot_revision: 4, session_id: "source-chat", turn_id: "source-turn", requester_id: "use-only",
      created_at: "2026-12-01T12:00:00Z", expires_at: "2026-12-08T12:00:00Z", resolved_at: null, resolved_by: null, result: null }] : [],
    proposalNext: null, proposalOlder: [],
  };
  const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
  t.after(() => page.close());
  const errors = []; page.on("pageerror", e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(value => localStorage.setItem("moyai-appearance", value), theme);
  await page.route(/\/api\/bot-peer-access-requests(?:\?|$)/, route => route.fulfill({
    json: { items: state.items, total: state.items.length, next_cursor: null },
  }));
  await page.route(/\/api\/bots(?:\/|$|\?)/, async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (path.includes("/peer-proposals")) {
      if (state.proposalError) return route.fulfill({ status: state.proposalError, json: { detail: "Proposal access unavailable." } });
      if (req.method() === "POST") {
        state.proposalWrites.push(req.postDataJSON());
        if (state.writeGate) await state.writeGate;
        if (state.writeError) return route.fulfill({ status: state.writeError, json: { detail: "Request changed. Review again." } });
        const proposal = state.proposals.find(value => value.id === path.split("/").at(-1));
        proposal.state = req.postDataJSON().decision === "approve" ? "applied" : "declined";
        proposal.reason = proposal.state === "applied" ? "Target-side approval is still required." : "No request was sent.";
        return route.fulfill({ json: proposal });
      }
      const older = new URL(req.url()).searchParams.has("before");
      return route.fulfill({ json: { proposals: older ? state.proposalOlder : state.proposals, next_before: older ? null : state.proposalNext } });
    }
    if (path.includes("/peer-access-requests")) {
      if (state.readError) return route.fulfill({ status: state.readError, json: { detail: "Access unavailable." } });
      if (req.method() === "PUT") {
        state.writes.push(req.postDataJSON());
        if (state.writeError) return route.fulfill({ status: state.writeError, json: { detail: "Request changed. Review again." } });
        state.items = [];
        return route.fulfill({ json: { id: item.id, revision: 3, state: req.postDataJSON().action === "approve" ? "approved" : "declined" } });
      }
      return route.fulfill({ json: { items: state.items, total: state.items.length, next_cursor: null } });
    }
    if (path.endsWith("/peer-requests")) return route.fulfill({ json: { items: state.sent, next_cursor: null } });
    if (path.includes("/peer-requests/")) {
      state.reads.push(path);
      if (req.method() === "PUT") {
        state.writes.push(req.postDataJSON());
        if (state.writeError) return route.fulfill({ status: state.writeError, json: { detail: "Request changed. Review again." } });
        state.receipt = { ...state.receipt, revision: state.receipt.revision + 1, state: req.postDataJSON().action === "request" ? "pending" : "cancelled" };
        state.sent = [state.receipt];
      }
      return route.fulfill({ json: state.receipt });
    }
    if (path.endsWith("/access-requests")) return route.fulfill({ json: { items: [], next_cursor: null, total: 0 } });
    if (path.endsWith("/sharing")) return route.fulfill({ json: { bot_id: bot.id, revision: bot.revision, members: [], exposure: [], member_lookup: "email" } });
    if (path.endsWith("/connections")) return route.fulfill({ json: { bot_id: bot.id, revision: bot.revision, items: [], can_add: false } });
    if (path.endsWith("/peers")) return route.fulfill({ json: { bot_id: bot.id, revision: bot.revision,
      outgoing: [], incoming: [], choices: [], choices_truncated: false, can_add: false } });
    if (path === "/api/bots") return route.fulfill({ json: { items: [bot] } });
    if (path === `/api/bots/${bot.id}`) return route.fulfill({ json: bot });
    return route.fallback();
  });
  await page.goto(fixture.base + (inventory ? "/#bots" : `/#bots/${bot.id}/${review ? "sharing" : "access"}`));
  await page.getByRole("heading", { name: inventory ? "Bots" : review ? "Who can use" : "What it can access", exact: true }).waitFor();
  return { page, state };
}

test("source uses a same-installation link, consents, cancels and requests again", async t => {
  const { page, state } = await open(t);
  await page.getByRole("button", { name: "Request bot connection", exact: true }).click();
  const dialog = page.getByRole("dialog"), send = dialog.getByRole("button", { name: "Send connection request" });
  await dialog.getByLabel("Bot link or ID").fill(fixture.base + "/#bots/" + targetId + "/chat");
  await dialog.getByLabel("Connection note (optional)").fill("Help with releases");
  assert.equal(await send.isEnabled(), false);
  assert.equal((await dialog.innerText()).includes("Private specialist"), false);
  await dialog.getByRole("checkbox").check(); await send.click();
  await page.getByText(/Request recorded. If this bot is available/).waitFor();
  assert.deepEqual(state.writes, [{ revision: 0, action: "request", reason: "Help with releases", acknowledge_audience: true }]);
  await page.getByRole("button", { name: "Cancel connection request" }).click();
  await page.getByText("Request cancelled.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Request again" }).click();
  assert.equal(await dialog.getByLabel("Bot link or ID").inputValue(), targetId);
  assert.deepEqual(state.writes[1], { revision: 1, action: "cancel" });
});

test("invalid and foreign links never query target access; conflicts preserve drafts", async t => {
  const { page, state } = await open(t);
  await page.getByRole("button", { name: "Request bot connection" }).click();
  const dialog = page.getByRole("dialog"), input = dialog.getByLabel("Bot link or ID");
  for (const value of ["not-a-bot", "https://other.example/#bots/" + targetId, "https://example.com/#bots/" + targetId]) {
    await input.fill(value);
    await dialog.getByText("Enter a bot ID or a bot link from this Moyai installation.").waitFor();
  }
  assert.equal(state.reads.length, 0);
  await input.fill(targetId);
  await dialog.getByLabel("Connection note (optional)").fill("Keep this draft");
  await dialog.getByRole("checkbox").check(); state.writeError = 409;
  await dialog.getByRole("button", { name: "Send connection request" }).click();
  await dialog.getByRole("alert").filter({ hasText: "Request changed" }).waitFor();
  assert.equal(await dialog.getByLabel("Connection note (optional)").inputValue(), "Keep this draft");
  assert.equal(state.writes.length, 1);
});

test("creator notification includes bot requests and links to review", async t => {
  const { page } = await open(t, { inventory: true });
  await page.getByRole("status").filter({ hasText: "1 pending access request" }).waitFor();
  await page.getByRole("link", { name: "Review requests", exact: true }).click();
  await page.getByRole("region", { name: "Bot connection requests" }).getByText("Release coordinator", { exact: true }).waitFor();
});

for (const width of [320, 768, 1440]) for (const theme of ["dark", "light"]) {
  test(`target grants reviewed current and future audience at ${width}px ${theme}`, async t => {
    const { page, state } = await open(t, { review: true, width, theme });
    assert.equal(await page.getByRole("link", { name: "Chat", exact: true }).count(), 0);
    const trigger = page.getByRole("button", { name: "Review connection from Release coordinator" });
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "Grant bot connection?" });
    const grant = dialog.getByRole("button", { name: "Grant connection", exact: true });
    assert.equal(await grant.isEnabled(), false);
    await dialog.getByText(/Indirect users and later sharing can enlarge/).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.equal(await dialog.evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Escape");
    await dialog.waitFor({ state: "detached" });
    await trigger.and(page.locator(":focus")).waitFor();
    assert.equal(await trigger.evaluate(el => el === document.activeElement), true);
    await trigger.click(); await dialog.getByRole("checkbox").check(); await grant.click();
    await page.getByText("No pending bot connection requests.", { exact: true }).waitFor();
    assert.deepEqual(state.writes, [{ revision: 2, source_revision: 4, target_revision: 9, action: "approve", acknowledge_audience: true }]);
  });
}

test("changed source audience disables the open review", async t => {
  const { page, state } = await open(t, { review: true });
  await page.getByRole("button", { name: "Review connection from Release coordinator" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("checkbox").check(); state.items[0].source_revision++;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await dialog.getByRole("alert").filter({ hasText: "This request or either bot changed" }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Grant connection", exact: true }).isEnabled(), false);
});

test("lost target sharing permission clears requests and closes review", async t => {
  const { page, state } = await open(t, { review: true });
  await page.getByRole("button", { name: "Review connection from Release coordinator" }).click();
  state.readError = 403;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByRole("dialog").waitFor({ state: "detached" });
  assert.equal(await page.getByText("Release coordinator", { exact: true }).count(), 0);
});

test("requester cannot review their own request; another reviewer can decline", async t => {
  const { page, state } = await open(t, { review: true });
  state.items[0].requester_id = "viewer";
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByText("Another person with Can share must review your request.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Review connection from Release coordinator" }).count(), 0);
  state.items[0].requester_id = "requester";
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByRole("button", { name: "Decline connection from Release coordinator" }).click();
  await page.getByText("No pending bot connection requests.", { exact: true }).waitFor();
  assert.deepEqual(state.writes, [{ revision: 2, source_revision: 4, target_revision: 9, action: "decline", acknowledge_audience: false }]);
});

for (const width of [320, 768, 1440]) for (const theme of ["dark", "light"]) {
  test(`source proposal requires disclosure consent at ${width}px ${theme}`, async t => {
    const { page, state } = await open(t, { proposals: true, width, theme });
    const row = page.getByRole("article", { name: `Request connection to ${targetId}` });
    const send = row.getByRole("button", { name: "Send exact request", exact: true });
    await send.waitFor();
    assert.equal(await send.isEnabled(), false);
    assert.equal((await row.innerText()).includes("Private specialist"), false);
    await row.getByText(/A different person with Can share/).waitFor();
    await row.getByRole("checkbox").focus();
    await row.getByRole("checkbox").press("Space");
    await row.getByRole("checkbox").press("Tab");
    assert.equal(await send.evaluate(el => el === document.activeElement), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.equal(await row.evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
    if (process.env.MOYAI_PEER_PROPOSAL_SCREENSHOTS) {
      const fs = require("node:fs/promises"), path = require("node:path");
      await fs.mkdir(process.env.MOYAI_PEER_PROPOSAL_SCREENSHOTS, { recursive: true });
      await row.screenshot({ path: path.join(process.env.MOYAI_PEER_PROPOSAL_SCREENSHOTS, `peer-proposal-${width}-${theme}.png`) });
    }
    let release;
    state.writeGate = new Promise(resolve => { release = resolve; });
    await send.click();
    assert.equal(await send.isEnabled(), false);
    release();
    await row.getByRole("status").filter({ hasText: "Target-side approval" }).waitFor();
    assert.equal(await send.count(), 0);
    assert.deepEqual(state.proposalWrites, [{ decision: "approve", acknowledge_audience: true }]);
    assert.deepEqual(state.writes, []);
  });
}

test("proposal conflicts, decline, pagination and permission loss preserve the source consent boundary", async t => {
  const { page, state } = await open(t, { proposals: true });
  const row = page.getByRole("article", { name: `Request connection to ${targetId}` });
  await row.getByRole("checkbox").check();
  state.writeError = 409;
  await row.getByRole("button", { name: "Send exact request" }).click();
  await row.getByRole("alert").filter({ hasText: "Request changed" }).waitFor();
  state.writeError = 0;
  await row.getByRole("button", { name: "Decline proposal" }).click();
  await row.getByRole("status").filter({ hasText: "No request was sent" }).waitFor();
  assert.deepEqual(state.proposalWrites.at(-1), { decision: "decline", acknowledge_audience: false });
  state.proposalNext = 42;
  state.proposalOlder = [{ ...state.proposals[0], id: "b".repeat(64), state: "stale", reason: "Source conversation was recycled." }];
  await page.getByRole("button", { name: "Refresh connection proposals" }).click();
  await page.getByRole("button", { name: "Older proposals" }).click();
  await row.getByRole("status").filter({ hasText: "recycled" }).waitFor();
  await page.getByRole("button", { name: "Newest proposals" }).click();
  await row.getByRole("status").filter({ hasText: "No request was sent" }).waitFor();
  state.proposalError = 403;
  await page.getByRole("button", { name: "Refresh connection proposals" }).click();
  await row.waitFor({ state: "detached" });
  await page.getByRole("alert").filter({ hasText: "Proposal access unavailable" }).waitFor();
});

test("cancellation proposals require an exact decision without sending a new request", async t => {
  const { page, state } = await open(t, { proposals: true });
  state.proposals[0].request.action = "cancel";
  await page.getByRole("button", { name: "Refresh connection proposals" }).click();
  const row = page.getByRole("article", { name: `Cancel connection to ${targetId}` });
  assert.equal(await row.getByRole("checkbox").count(), 0);
  await row.getByRole("button", { name: "Cancel target request", exact: true }).click();
  assert.deepEqual(state.proposalWrites, [{ decision: "approve", acknowledge_audience: false }]);
});

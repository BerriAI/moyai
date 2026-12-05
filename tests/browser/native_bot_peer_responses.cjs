// Supplementary React checks. Real gateway/Temporal proof uses the local app.
const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await fixture?.close(); });

function pending() {
  const questions = [{ header: "Color", question: "Which release color?", multi_select: false,
    options: [{ label: "Blue", description: "Use the blue release." }, { label: "Green", description: "Use the green release." }] }];
  return { calls: [{ tool_name: "ask_user_question", tool_call_id: "color", args: { questions } }],
    approvals: [], metadata: {}, questions: [{ id: "color", questions }] };
}

async function open(t, { width = 1440, theme = "dark", approval = false, secure = false } = {}) {
  fixture.reset();
  const bot = { id: "source-bot", owner_id: "creator", name: "Release coordinator", description: "",
    avatar: "moyai", state: "active", revision: 1, shared: true, can_archive: false,
    permissions: { can_use: true, can_configure: false, can_share: false },
    created_at: "2026-11-30", updated_at: "2026-11-30" };
  const session = { id: "source-chat", owner_id: "creator", title: bot.name, surface: "bot",
    visibility: "private", model: "test-model", status: "idle", active_turn: null, can_manage: false,
    pinned: false, folder: "", archived: false, deleted: false, workspace: null, save_warning: null,
    updated_at: "2026-11-30T00:00:00Z" };
  const item = { turn_id: "peer-turn", bot_id: "target-bot", bot_name: "Private release specialist",
    pending: secure ? null : pending(), blocked_reason: secure ? "This task needs a secure input that cannot be completed through another bot yet." : null };
  if (approval) item.pending.approvals = [{ tool_name: "account_create_issue", tool_call_id: "create-issue", args: { title: "Release" } }];
  const state = { items: [item], nextBefore: null, older: [], writes: [], reads: [], directReads: [], status: 200, writeStatus: 202, keepPending: false };
  const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.addInitScript(value => localStorage.setItem("moyai-appearance", value), theme);
  await page.route(/\/api\//, async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    const json = (data, status = 200) => route.fulfill({ json: data, status });
    if (path === "/api/me") return json({ user: { id: "viewer", name: "Original requester", role: "member", individual: true },
      csrf: "fixture-csrf", product_mode: "standalone", models: ["test-model"], default_model: "test-model",
      preferences: { connection_ids: [], delivery_mode: "asap" } });
    if (path === "/api/bots") return json({ items: [bot] });
    if (path.startsWith("/api/bots/source-bot")) return json(path.endsWith("/conversation") ? session : bot);
    if (path.startsWith("/api/sessions/target-chat") || path.startsWith("/api/bots/target-bot")) {
      state.directReads.push(path); return json({ detail: "No direct target access." }, 404);
    }
    if (path === "/api/sessions/source-chat/peer-requests") {
      state.reads.push(url.searchParams.get("before"));
      if (state.status !== 200) return json({ detail: "Your source access changed." }, state.status);
      return json({ items: url.searchParams.has("before") ? state.older : state.items,
        next_before: url.searchParams.has("before") ? null : state.nextBefore });
    }
    if (path === "/api/sessions/source-chat/peer-answers") {
      state.writes.push(request.postDataJSON());
      if (state.writeStatus !== 202) return json({ detail: "Response temporarily unavailable." }, state.writeStatus);
      if (!state.keepPending) state.items = [];
      return json({ id: "resumed-turn", session_id: "target-chat", actor_id: "viewer", model: "test-model",
        status: "queued", mode: "when_idle", parent_turn: null, enqueue_id: null, connections: [],
        accepted_at: null, usage: {}, error: null, created_at: "2026-11-30", finished_at: null }, 202);
    }
    if (path === "/api/sessions/source-chat") return json({ session, bot: { bot, role: "coordinator", can_send: true },
      turns: [], messages: [], transcript_version: "1", pending: null });
    if (path.startsWith("/api/sessions/source-chat/")) {
      if (path.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream", body: "event: connected\ndata: {}\n\n" });
      if (path.endsWith("/workspace")) return json({ links: [], files: [], sources: [], subagents: [] });
      if (path.endsWith("/work") || path.includes("/progress/")) return json({ messages: [], tools: [], subagents: [] });
      if (path.endsWith("/read")) return json({ ok: true });
      return json([]);
    }
    return route.fallback();
  });
  await page.goto(fixture.base + "/#bots/source-bot/chat");
  await page.getByRole("region", { name: "Replies from connected bots" }).waitFor();
  return { page, state };
}

for (const width of [1440, 768, 320]) for (const theme of ["dark", "light"]) {
  test(`original human answers a connected bot at ${width}px in ${theme}`, async t => {
    const { page, state } = await open(t, { width, theme });
    const region = page.getByRole("region", { name: "Replies from connected bots" });
    await region.getByRole("heading", { name: "Reply to Private release specialist" }).waitFor();
    const choice = region.getByRole("button", { name: "Green", exact: true });
    await choice.focus(); await choice.press("Enter");
    await region.waitFor({ state: "hidden" });
    assert.equal(state.writes.length, 1);
    assert.equal(state.writes[0].turn_id, "peer-turn");
    assert.deepEqual(state.writes[0].answers.color.answers, [{ header: "Color", selected: ["Green"], custom_answer: null }]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(state.directReads, []);
  });
}

test("peer approval requires an explicit decision and keeps the accepted form disabled", async t => {
  const { page, state } = await open(t, { approval: true });
  state.keepPending = true;
  const region = page.getByRole("region", { name: "Replies from connected bots" });
  await region.getByRole("button", { name: "Blue", exact: true }).click();
  assert.equal(state.writes.length, 0);
  assert.equal(await region.getByRole("button", { name: "Continue", exact: true }).isEnabled(), false);
  await region.getByRole("button", { name: "Decline", exact: true }).click();
  await region.getByRole("button", { name: "Continue", exact: true }).click();
  await region.getByRole("status").filter({ hasText: "Answer sent" }).waitFor();
  assert.deepEqual(state.writes[0].approvals, { "create-issue": false });
  assert.equal(await region.getByRole("button", { name: "Blue", exact: true }).isEnabled(), false);
  await region.getByRole("button", { name: "Refresh conversation", exact: true }).click();
  assert.equal(state.writes.length, 1);
});

test("peer answer retries retain identity; permission loss clears protected questions", async t => {
  const { page, state } = await open(t);
  state.writeStatus = 503;
  const region = page.getByRole("region", { name: "Replies from connected bots" });
  const answer = region.getByRole("textbox", { name: "Custom answer for Color", exact: true });
  await answer.fill("A written release decision"); await answer.press("Enter");
  await region.getByRole("alert").waitFor();
  assert.equal(await answer.inputValue(), "A written release decision");
  state.writeStatus = 403;
  await answer.press("Enter");
  await region.getByRole("alert").filter({ hasText: "Your access changed" }).waitFor();
  assert.equal(state.writes[0].request_key, state.writes[1].request_key);
  assert.equal(await region.getByText("Which release color?", { exact: true }).count(), 0);
  assert.equal(await region.getByText("Private release specialist", { exact: true }).count(), 0);
});

test("secure peer inputs expose only their blocked status", async t => {
  const { page, state } = await open(t, { secure: true });
  const region = page.getByRole("region", { name: "Replies from connected bots" });
  await region.getByRole("status").filter({ hasText: "secure input" }).waitFor();
  assert.equal(await region.getByRole("textbox").count(), 0);
  assert.equal(await region.getByRole("button").count(), 0);
  assert.deepEqual(state.directReads, []);
});

test("peer request pagination can return to current requests", async t => {
  const { page, state } = await open(t);
  state.nextBefore = "opaque-source-and-viewer-cursor";
  state.older = [{ ...state.items[0], turn_id: "older-turn", bot_name: "Earlier specialist" }];
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByRole("button", { name: "Older requests" }).click();
  await page.getByRole("heading", { name: "Reply to Earlier specialist" }).waitFor();
  assert.ok(state.reads.includes("opaque-source-and-viewer-cursor"));
  await page.getByRole("button", { name: "Newest requests" }).click();
  await page.getByRole("heading", { name: "Reply to Private release specialist" }).waitFor();
});

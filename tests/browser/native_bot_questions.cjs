// Supplementary real React checks with synthetic APIs, not live-provider proof.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await fixture?.close(); });

function question(id, summary) {
  const questions = [{ header: "Color", question: summary, multi_select: false,
    options: [{ label: "Blue", description: "Use the blue release." }, { label: "Green", description: "Use the green release." }] }];
  return { turn_id: id, session_id: "source-chat", summary, state: "pending", reason: null,
    created_at: "2026-12-01T12:00:00Z", can_cancel: true, deadline: null,
    pending: { calls: [{ tool_name: "ask_user_question", tool_call_id: "color", args: { questions } }],
      approvals: [], metadata: {}, questions: [{ id: "color", questions }] } };
}

async function open(t, { width = 1440, theme = "dark" } = {}) {
  fixture.reset();
  const bot = { id: "source-bot", owner_id: "creator", name: "Release coordinator", description: "",
    avatar: "moyai", state: "active", revision: 1, shared: true, can_archive: false,
    permissions: { can_use: true, can_configure: false, can_share: false },
    created_at: "2026-12-01", updated_at: "2026-12-01" };
  const session = { id: "source-chat", owner_id: "creator", title: bot.name, surface: "bot",
    visibility: "private", model: "test-model", status: "running", active_turn: "another-sender-turn", can_manage: false,
    pinned: false, folder: "", archived: false, deleted: false, workspace: null, save_warning: null,
    updated_at: "2026-12-01T12:00:00Z" };
  const state = { items: [question("first", "Which release color?"), question("second", "Which calendar color?")],
    closed: [], older: [], nextBefore: null, writes: [], deletes: [], stops: [], reads: [], status: 200,
    writeStatus: 202, answerGate: null, readGate: null, keepPending: false };
  const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.addInitScript(value => localStorage.setItem("moyai-appearance", value), theme);
  await page.route(/\/api\//, async route => {
    const request = route.request(), url = new URL(request.url()), pathname = url.pathname;
    const json = (data, status = 200) => route.fulfill({ json: data, status });
    if (pathname === "/api/me") return json({ user: { id: "viewer", name: "Original requester", role: "member", individual: true },
      csrf: "fixture-csrf", product_mode: "standalone", models: ["test-model"], default_model: "test-model",
      preferences: { connection_ids: [], delivery_mode: "asap" } });
    if (pathname === "/api/bots") return json({ items: [bot] });
    if (pathname.startsWith("/api/bots/source-bot")) return json(pathname.endsWith("/conversation") ? session : bot);
    if (pathname === "/api/sessions/source-chat/questions") {
      state.reads.push({ before: url.searchParams.get("before"), view: url.searchParams.get("view") });
      const response = { items: url.searchParams.has("before") ? state.older
        : url.searchParams.get("view") === "closed" ? state.closed : state.items,
        next_before: url.searchParams.has("before") ? null : state.nextBefore, has_questions: true };
      if (state.readGate) await state.readGate;
      if (state.status !== 200) return json({ detail: "Your source access changed." }, state.status);
      return json(response);
    }
    if (pathname.startsWith("/api/sessions/source-chat/questions/") && request.method() === "DELETE") {
      const id = pathname.split("/").at(-1);
      state.deletes.push(id);
      const item = state.items.find(item => item.turn_id === id);
      state.closed.push({ ...item, state: "cancelled", reason: "You cancelled this question.",
        pending: null, can_cancel: false });
      state.items = state.items.filter(item => item.turn_id !== id);
      return json({ turn_id: id, cancelled: true });
    }
    if (pathname === "/api/sessions/source-chat/answers") {
      const body = request.postDataJSON();
      state.writes.push(body);
      if (state.answerGate) await state.answerGate;
      if (state.writeStatus !== 202) return json({ detail: "This question is no longer active." }, state.writeStatus);
      if (!state.keepPending) {
        state.closed.push({ ...state.items.find(item => item.turn_id === body.turn_id),
          state: "answered", reason: "Your answer was accepted as a new input to the bot.", pending: null, can_cancel: false });
        state.items = state.items.filter(item => item.turn_id !== body.turn_id);
      }
      return json({ id: "answer-turn", session_id: session.id, actor_id: "viewer", model: "test-model",
        status: "queued", mode: "when_idle", parent_turn: null, enqueue_id: null, connections: [],
        accepted_at: null, usage: {}, error: null, created_at: "2026-12-01", finished_at: null }, 202);
    }
    if (pathname === "/api/sessions/source-chat/stop") { state.stops.push(pathname); return json({}); }
    if (pathname === "/api/sessions/source-chat") return json({ session, bot: { bot, role: "coordinator", can_send: true },
      turns: [], messages: [], transcript_version: "1", pending: null });
    if (pathname.startsWith("/api/sessions/source-chat/")) {
      if (pathname.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream", body: "event: connected\ndata: {}\n\n" });
      if (pathname.endsWith("/workspace")) return json({ links: [], files: [], sources: [], subagents: [] });
      if (pathname.endsWith("/work") || pathname.includes("/progress/")) return json({ messages: [], tools: [], subagents: [] });
      if (pathname.endsWith("/read")) return json({ ok: true });
      if (pathname.endsWith("/peer-requests")) return json({ items: [], next_before: null });
      return json([]);
    }
    return route.fallback();
  });
  await page.goto(fixture.base + "/#bots/source-bot/chat");
  const region = page.getByRole("region", { name: "Saved bot questions" });
  await region.getByRole("article", { name: "Which release color?" }).waitFor();
  return { page, region, state };
}

for (const width of [1440, 768, 320]) for (const theme of ["dark", "light"]) {
  test(`independent questions support keyboard answers at ${width}px in ${theme}`, async t => {
    const { page, region, state } = await open(t, { width, theme });
    assert.equal(await region.getByRole("article").count(), 2);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (process.env.MOYAI_BOT_QUESTIONS_ARTIFACTS) {
      await fs.mkdir(process.env.MOYAI_BOT_QUESTIONS_ARTIFACTS, { recursive: true });
      await page.screenshot({ path: path.join(process.env.MOYAI_BOT_QUESTIONS_ARTIFACTS,
        `bots-questions-${width}-${theme}.png`), fullPage: true });
    }
    const first = region.getByRole("article", { name: "Which release color?" });
    const choice = first.getByRole("button", { name: "Green", exact: true });
    await choice.focus(); await choice.press("Enter");
    await first.waitFor({ state: "hidden" });
    assert.equal(state.writes.length, 1);
    assert.equal(state.writes[0].turn_id, "first");
    assert.deepEqual(state.writes[0].answers.color.answers, [{ header: "Color", selected: ["Green"], custom_answer: null }]);
    await region.getByRole("article", { name: "Which calendar color?" }).waitFor();
    assert.deepEqual(state.stops, []);
  });
}

test("in-flight answers disable only that question and cannot be submitted twice", async t => {
  const { region, state } = await open(t);
  let release;
  state.answerGate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  state.keepPending = true;
  const first = region.getByRole("article", { name: "Which release color?" });
  const second = region.getByRole("article", { name: "Which calendar color?" });
  await first.getByRole("button", { name: "Blue", exact: true }).click();
  await first.getByRole("status").filter({ hasText: "Sending…" }).waitFor();
  assert.equal(await first.getByRole("button", { name: "Cancel question" }).isEnabled(), false);
  assert.equal(await first.getByRole("button", { name: "Green", exact: true }).isEnabled(), false);
  assert.equal(await second.getByRole("button", { name: "Green", exact: true }).isEnabled(), true);
  release();
  await first.getByRole("status").filter({ hasText: "Answer sent" }).waitFor();
  await first.getByRole("button", { name: "Refresh conversation" }).click();
  assert.equal(state.writes.length, 1);
});

test("exact cancellation confirms, preserves other work and shows a closed reason", async t => {
  const { page, region, state } = await open(t);
  const first = region.getByRole("article", { name: "Which release color?" });
  await first.getByRole("button", { name: "Cancel question" }).click();
  let dialog = page.getByRole("dialog", { name: "Cancel this question?" });
  await dialog.getByRole("button", { name: "Keep question" }).press("Enter");
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(state.deletes, []);
  assert.equal(await first.getByRole("button", { name: "Cancel question" }).evaluate(el => el === document.activeElement), true);
  await first.getByRole("button", { name: "Cancel question" }).click();
  dialog = page.getByRole("dialog", { name: "Cancel this question?" });
  await dialog.getByRole("button", { name: "Cancel question", exact: true }).click();
  await first.waitFor({ state: "hidden" });
  assert.deepEqual(state.deletes, ["first"]);
  assert.deepEqual(state.stops, []);
  await region.getByRole("article", { name: "Which calendar color?" }).waitFor();
  await region.getByRole("button", { name: "Closed questions", exact: true }).click();
  await first.getByRole("status").filter({ hasText: "You cancelled" }).waitFor();
  assert.equal(await first.getByRole("button").count(), 0);
});

test("a stale answer refreshes to the closed state without applying it", async t => {
  const { region, state } = await open(t);
  const first = region.getByRole("article", { name: "Which release color?" });
  state.writeStatus = 409;
  state.closed = [{ ...state.items[0], state: "cancelled",
    reason: "This question is no longer active because the bot's chat was restarted.", pending: null, can_cancel: false }];
  state.items = state.items.slice(1);
  await first.getByRole("button", { name: "Blue", exact: true }).click();
  await first.waitFor({ state: "hidden" });
  await region.getByRole("button", { name: "Closed questions", exact: true }).click();
  await first.getByRole("status").filter({ hasText: "restarted" }).waitFor();
  assert.equal(await first.getByRole("button").count(), 0);
  assert.equal(state.writes.length, 1);
});

test("permission loss clears all protected questions and retry retains answer identity", async t => {
  const { region, state } = await open(t);
  state.writeStatus = 503;
  const first = region.getByRole("article", { name: "Which release color?" });
  const answer = first.getByRole("textbox", { name: "Custom answer for Color", exact: true });
  await answer.fill("Use our release schedule"); await answer.press("Enter");
  await first.getByRole("alert").waitFor();
  assert.equal(await answer.inputValue(), "Use our release schedule");
  state.writeStatus = 403; state.status = 403;
  await answer.press("Enter");
  await region.getByRole("alert").filter({ hasText: "Your access changed" }).waitFor();
  assert.equal(state.writes[0].request_key, state.writes[1].request_key);
  assert.equal(await region.getByRole("article").count(), 0);
});

test("bounded pagination and changed filters ignore a late page response", async t => {
  const { region, state } = await open(t);
  state.nextBefore = "opaque-viewer-session-cursor";
  state.older = [question("older", "An earlier release?")];
  await region.getByRole("button", { name: "Refresh questions" }).click();
  await region.getByRole("button", { name: "Older questions" }).click();
  await region.getByRole("article", { name: "An earlier release?" }).waitFor();
  assert.ok(state.reads.some(read => read.before === state.nextBefore));
  await region.getByRole("button", { name: "Newest questions" }).click();
  await region.getByRole("article", { name: "Which release color?" }).waitFor();
  let release;
  state.readGate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  await region.getByRole("button", { name: "Older questions" }).click();
  await region.getByRole("button", { name: "Closed questions", exact: true }).click();
  state.readGate = null; release();
  await region.getByRole("status").filter({ hasText: "No closed questions" }).waitFor();
  assert.equal(await region.getByRole("article").count(), 0);
});

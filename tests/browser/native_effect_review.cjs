// Actual React UI with synthetic API receipts. Not live-provider E2E evidence.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await fixture?.close(); });

async function open(t, { width = 1440, theme = "dark", partial = false, running = false, chatRole = null } = {}) {
  fixture.reset();
  const bot = { id: "review-bot", owner_id: "viewer", name: "Release coordinator", description: "",
    avatar: "moyai", state: "active", revision: 1, shared: false, can_archive: true,
    permissions: { can_use: true, can_configure: true, can_share: true },
    created_at: "2026-12-01", updated_at: "2026-12-01" };
  const session = { id: "review-chat", owner_id: chatRole ? "chat-owner" : "viewer", title: bot.name,
    surface: chatRole ? "web" : "bot", chat_role: chatRole,
    visibility: chatRole ? "restricted" : "private", model: "test-model", status: running ? "running" : "stopped",
    active_turn: running ? "write-turn" : null, can_manage: false, pinned: false, folder: "",
    archived: false, deleted: false, workspace: null, save_warning: null, updated_at: "2026-12-01T00:00:00Z" };
  const effect = { id: "uncertain-write", turn_id: "write-turn", tool_name: "mcp_example_create",
    arguments: { content: "Isolated release note" }, review: {
      receipt_version: "a".repeat(64), phase: partial ? "partial" : "unknown",
      status: running ? "in_progress" : "escalated", created_at: "2026-12-01T00:00:00Z",
      escalation_at: "2026-12-01T00:15:00Z", can_review: !running,
      can_mark_not_executed: !partial, acknowledged_parts: partial ? 1 : 0,
      recorded_evidence: { connector_phase: partial ? "partial" : "unknown", receipt: { reference: "first-part" } },
    } };
  const state = { session, effects: [effect], writes: [], status: 200, keepPending: false };
  const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.addInitScript(value => localStorage.setItem("moyai-appearance", value), theme);
  await page.route(/\/api\//, async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const json = (data, status = 200) => route.fulfill({ json: data, status });
    if (path === "/api/me") return json({ user: { id: "viewer", name: "Original requester", role: "member", individual: true },
      csrf: "fixture-csrf", product_mode: "standalone", models: ["test-model"], default_model: "test-model",
      preferences: { connection_ids: [], delivery_mode: "asap" } });
    if (path === "/api/bots") return json({ items: [bot] });
    if (path.startsWith("/api/bots/review-bot")) return json(path.endsWith("/conversation") ? session : bot);
    if (path === "/api/effects/uncertain-write/resolve") {
      state.writes.push(request.postDataJSON());
      if (state.status !== 200) return json({ detail: state.status === 409 ? "Evidence changed. Refresh before reviewing." : "Your access changed." }, state.status);
      if (!state.keepPending) state.effects = [];
      return json({ recorded: true });
    }
    if (path === "/api/sessions/review-chat") return json({
      session, ...(chatRole ? {} : { bot: { bot, role: "coordinator", can_send: true } }), turns: [], messages: [],
      transcript_version: "1", pending: null, has_unsettled_effects: state.effects.length > 0, effects: state.effects,
    });
    if (path.startsWith("/api/sessions/review-chat/")) {
      if (path.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream", body: "event: connected\ndata: {}\n\n" });
      if (path.endsWith("/workspace")) return json({ links: [], files: [], sources: [], subagents: [] });
      if (path.endsWith("/work") || path.includes("/progress/")) return json({ messages: [], tools: [], subagents: [] });
      if (path.endsWith("/peer-requests")) return json({ items: [], next_before: null });
      if (path.endsWith("/read")) return json({ ok: true });
      return json([]);
    }
    return route.fallback();
  });
  await page.goto(fixture.base + (chatRole ? "/#review-chat" : "/#bots/review-bot/chat"));
  const region = page.getByRole("region", { name: "Actions needing review" });
  await region.getByRole("button", { name: "Inspect action", exact: true }).click();
  return { page, state, region };
}

for (const width of [1440, 768, 320]) for (const theme of ["dark", "light"]) {
  test(`evidence review at ${width}px in ${theme}`, async t => {
    const { page, state, region } = await open(t, { width, theme });
    const submit = region.getByRole("button", { name: "Record verified outcome", exact: true });
    assert.equal(await submit.isEnabled(), false);
    await region.getByRole("textbox", { name: "Evidence checked at the destination" }).fill("Verified provider object first-part.");
    assert.equal(await submit.isEnabled(), false);
    const choice = region.getByRole("button", { name: "Completed", exact: true });
    await choice.focus(); await choice.press("Enter");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (process.env.MOYAI_UI_EVIDENCE_DIR) {
      await fs.mkdir(process.env.MOYAI_UI_EVIDENCE_DIR, { recursive: true });
      await region.screenshot({ path: path.join(process.env.MOYAI_UI_EVIDENCE_DIR, `review-${width}-${theme}.png`) });
    }
    await submit.click();
    await region.waitFor({ state: "hidden" });
    assert.deepEqual(state.writes, [{ outcome: "completed", evidence: "Verified provider object first-part.", receipt_version: "a".repeat(64) }]);
  });
}

test("partial and active actions refuse inappropriate review choices", async t => {
  const { region, state } = await open(t, { partial: true });
  assert.equal(await region.getByRole("button", { name: "Not executed", exact: true }).isEnabled(), false);
  assert.match(await region.innerText(), /1 part is confirmed/);
  await region.getByRole("button", { name: "Partially completed", exact: true }).click();
  await region.getByText("Identify the completed parts and verify that the remainder did not run. If any part is still uncertain, leave the action unresolved.").waitFor();
  await region.getByRole("textbox", { name: "Evidence checked at the destination" }).fill("First-part completed; provider audit confirms the remainder was rejected.");
  await region.getByRole("button", { name: "Record verified outcome", exact: true }).click();
  await region.waitFor({ state: "hidden" });
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].outcome, "partially_completed");
});

test("running task keeps evidence visible and settlement disabled", async t => {
  const { region, state } = await open(t, { running: true });
  await region.getByText("Stop or finish the active task before recording a review.").waitFor();
  assert.equal(await region.getByRole("button", { name: "Completed", exact: true }).isEnabled(), false);
  assert.deepEqual(state.writes, []);
});

test("restricted-chat viewer can inspect evidence without recording an outcome", async t => {
  const { region, state } = await open(t, { chatRole: "viewer" });
  await region.getByText("Arguments and recorded evidence", { exact: true }).click();
  assert.match(await region.getByLabel("Recorded action evidence").innerText(), /first-part/);
  for (const name of ["Completed", "Partially completed", "Not executed", "Record verified outcome"]) {
    assert.equal(await region.getByRole("button", { name, exact: true }).isEnabled(), false);
  }
  assert.equal(await region.getByRole("textbox", { name: "Evidence checked at the destination" }).isEnabled(), false);
  await region.getByRole("button", { name: "Hide action", exact: true }).click();
  await region.getByRole("button", { name: "Inspect action", exact: true }).click();
  assert.deepEqual(state.writes, []);
});

test("an open effect review becomes read-only when its requester is downgraded to viewer", async t => {
  const { page, region, state } = await open(t, { chatRole: "contributor" });
  const notes = region.getByRole("textbox", { name: "Evidence checked at the destination" });
  const submit = region.getByRole("button", { name: "Record verified outcome", exact: true });
  await notes.fill("Verified provider object first-part.");
  await region.getByRole("button", { name: "Completed", exact: true }).click();
  assert.equal(await submit.isEnabled(), true);
  state.session.chat_role = "viewer";
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByText("You have viewer access to this chat.", { exact: true }).waitFor();
  assert.equal(await submit.isEnabled(), false);
  assert.equal(await notes.isEnabled(), false);
  assert.equal(await notes.inputValue(), "Verified provider object first-part.");
  await region.getByText("Arguments and recorded evidence", { exact: true }).click();
  assert.match(await region.getByLabel("Recorded action evidence").innerText(), /first-part/);
  await region.locator("form").evaluate(form => form.requestSubmit());
  assert.deepEqual(state.writes, []);
  state.session.chat_role = "contributor";
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByText("You have viewer access to this chat.", { exact: true }).waitFor({ state: "hidden" });
  await submit.click();
  await region.waitFor({ state: "hidden" });
  assert.deepEqual(state.writes, [{ outcome: "completed", evidence: "Verified provider object first-part.", receipt_version: "a".repeat(64) }]);
});

test("changed evidence preserves notes and requires a fresh outcome decision", async t => {
  const { page, region, state } = await open(t);
  const notes = region.getByRole("textbox", { name: "Evidence checked at the destination" });
  await notes.fill("Verified provider destination at 10:45.");
  await region.getByRole("button", { name: "Not executed", exact: true }).click();
  state.effects[0].review.receipt_version = "b".repeat(64);
  state.effects[0].review.phase = "partial";
  state.effects[0].review.acknowledged_parts = 1;
  state.effects[0].review.can_mark_not_executed = false;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await region.getByRole("button", { name: "Review updated evidence" }).click();
  assert.equal(await notes.inputValue(), "Verified provider destination at 10:45.");
  assert.equal(await region.getByRole("button", { name: "Record verified outcome" }).isEnabled(), false);
  assert.equal(await region.getByRole("button", { name: "Not executed", exact: true }).isEnabled(), false);
  assert.deepEqual(state.writes, []);
});

test("accepted review remains disabled if the read still shows the action", async t => {
  const { region, state } = await open(t);
  state.keepPending = true;
  await region.getByRole("textbox", { name: "Evidence checked at the destination" }).fill("Verified provider object first-part.");
  await region.getByRole("button", { name: "Completed", exact: true }).click();
  await region.getByRole("button", { name: "Record verified outcome", exact: true }).click();
  await region.getByRole("button", { name: "Review recorded", exact: true }).waitFor();
  assert.equal(await region.getByRole("button", { name: "Review recorded", exact: true }).isEnabled(), false);
  await region.getByRole("button", { name: "Refresh conversation", exact: true }).click();
  assert.equal(state.writes.length, 1);
});

test("late evidence after an accepted review permits a fresh versioned review", async t => {
  const { page, region, state } = await open(t);
  state.keepPending = true;
  const notes = region.getByRole("textbox", { name: "Evidence checked at the destination" });
  await notes.fill("No matching object before late provider evidence.");
  await region.getByRole("button", { name: "Not executed", exact: true }).click();
  await region.getByRole("button", { name: "Record verified outcome", exact: true }).click();
  await region.getByRole("button", { name: "Review recorded", exact: true }).waitFor();
  Object.assign(state.effects[0].review, {
    receipt_version: "b".repeat(64), phase: "partial", acknowledged_parts: 1,
    can_mark_not_executed: false,
  });
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await region.getByRole("button", { name: "Review updated evidence" }).click();
  assert.equal(await notes.inputValue(), "No matching object before late provider evidence.");
  assert.equal(await region.getByRole("button", { name: "Not executed", exact: true }).isEnabled(), false);
  assert.equal(state.writes.length, 1);
  await notes.fill("Late part exists; provider audit confirms the remainder did not run.");
  await region.getByRole("button", { name: "Partially completed", exact: true }).click();
  state.keepPending = false;
  await region.getByRole("button", { name: "Record verified outcome", exact: true }).click();
  await region.waitFor({ state: "hidden" });
  assert.deepEqual(state.writes.map(({ outcome, receipt_version }) => [outcome, receipt_version]), [
    ["not_executed", "a".repeat(64)], ["partially_completed", "b".repeat(64)],
  ]);
});

test("permission denial clears protected evidence and never retries the write", async t => {
  const { page, region, state } = await open(t);
  state.status = 403;
  await region.getByRole("textbox", { name: "Evidence checked at the destination" }).fill("Verified private destination first-part.");
  await region.getByRole("button", { name: "Completed", exact: true }).click();
  await region.getByRole("button", { name: "Record verified outcome", exact: true }).click();
  await region.waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("textbox", { name: "Evidence checked at the destination" }).count(), 0);
  assert.equal(state.writes.length, 1);
});

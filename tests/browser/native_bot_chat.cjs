// Supplementary interaction/permission races. Live model proof uses the actual local app.
const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await fixture?.close(); });

function question(turn_id, can_reply_with_text = true) {
  const questions = [{ header: "Choice", question: `Reply to ${turn_id}?`, multi_select: false, options: [{ label: "Yes" }, { label: "No" }] }];
  return { turn_id, can_reply_with_text, pending: { calls: [{ tool_call_id: turn_id, tool_name: "ask_user_question", args: { questions } }],
    approvals: [], metadata: {}, questions: [{ id: turn_id, questions }] } };
}

async function open(t, options = {}) {
  fixture.reset();
  const state = {
    status: 200, sessionStatus: 200, dropNextResponse: false, inputs: [], inputPaths: [], unexpected: [], turns: [], messages: [], opens: 0,
    botQuestions: [], moreBotQuestions: false, answers: [], answerRefreshError: false,
    role: options.role ?? "coordinator", canSend: options.readOnly !== true,
    bot: { id: "release-bot", owner_id: "creator", name: "Release helper", description: "Keep the release on track.",
      avatar: "moyai", state: "active", revision: 1, shared: true, can_archive: false,
      permissions: { can_use: true, can_configure: false, can_share: false },
      created_at: "2026-11-28T20:00:00Z", updated_at: "2026-11-28T20:00:00Z" },
    session: { id: "bot-chat", owner_id: "creator", title: "Original bot name", surface: "bot", visibility: "private",
      model: "bot-model", status: "idle", active_turn: null, can_manage: false, pinned: false, folder: "",
      archived: false, deleted: false, workspace: null, save_warning: null, updated_at: "2026-11-28T20:00:00Z" },
  };
  const page = await browser.newPage({ viewport: { width: options.width ?? 1440, height: 1000 }, reducedMotion: "reduce" });
  await page.addInitScript(theme => localStorage.setItem("moyai-appearance", theme), options.theme ?? "dark");
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.route(/\/api\//, async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    const json = (data, status = 200) => route.fulfill({ json: data, status });
    if (path === "/api/me") return json({
      user: { id: "viewer", name: "Sam Reviewer", role: "member", individual: true }, csrf: "fixture-csrf",
      product_mode: "standalone", models: ["personal-model"], default_model: "personal-model",
      preferences: { connection_ids: ["personal-account"], delivery_mode: "asap" },
    });
    if (path === "/api/bots") return json({ items: [state.bot] });
    if (path.startsWith("/api/bots/")) {
      if (state.status !== 200) return json({ detail: "Bot access removed." }, state.status);
      if (path.endsWith("/conversation")) {
        state.opens++;
        if (options.openGate) await options.openGate.promise;
        return json(state.session);
      }
      if (path.endsWith("/messages")) {
        state.inputPaths.push(path);
        state.inputs.push(request.postDataJSON());
        const body = state.inputs.at(-1);
        const accepted = state.turns.find(turn => turn.request_key === body.request_key);
        if (accepted) return json(accepted, 202);
        const turn = { id: `turn-${state.inputs.length}`, request_key: body.request_key, actor_id: "viewer", session_id: state.session.id,
          status: "queued", mode: "when_idle", model: "bot-model", connections: ["bot-grant"], usage: {},
          error: null, created_at: new Date().toISOString(), accepted_at: null, finished_at: null,
          parent_turn: null, enqueue_id: null };
        state.turns.unshift(turn);
        state.messages.push({ id: state.messages.length + 1, turn_id: turn.id, author_id: "viewer",
          author_name: "Sam Reviewer", is_self: true, role: "user", content: body.prompt, attachments: [] });
        if (state.dropNextResponse) { state.dropNextResponse = false; return route.abort("failed"); }
        return json(turn, 202);
      }
      return json(state.bot);
    }
    if (path.startsWith("/api/sessions/bot-chat")) {
      if (path.endsWith("/answers")) {
        state.answers.push(request.postDataJSON());
        if (state.answerRefreshError) state.sessionStatus = 503;
        return json({ ok: true });
      }
      if (state.sessionStatus !== 200) return json({ detail: "Conversation access removed." }, state.sessionStatus);
      if (path.endsWith("/peer-requests")) return json({ items: [], next_before: null });
      if (path === "/api/sessions/bot-chat") return json({
        session: state.session, bot: { bot: state.bot, role: state.role, can_send: state.canSend && state.bot.state === "active" },
        turns: state.turns, messages: state.messages, transcript_version: String(state.messages.length), pending: null,
        bot_questions: state.botQuestions, more_bot_questions: state.moreBotQuestions,
        can_answer: Boolean(state.session.active_turn), can_reply_with_text: Boolean(state.session.active_turn),
      });
      if (path.endsWith("/messages") && request.method() === "POST") {
        state.unexpected.push(path); return json({ detail: "Use the bot endpoint." }, 409);
      }
      if (path.endsWith("/messages")) return json(state.messages);
      if (path.endsWith("/read")) return json({ ok: true });
      if (path.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream", body: "event: connected\ndata: {}\n\n" });
      if (path.includes("/progress/") || path.endsWith("/work")) return json({ messages: [], tools: [], subagents: [] });
      if (path.endsWith("/workspace")) return json({ links: [], files: [], sources: [], subagents: [] });
      return json([]);
    }
    if (path === "/api/skills" || path === "/api/connections" && url.searchParams.has("session_id")) {
      state.unexpected.push(path); return json([], 403);
    }
    return route.fallback();
  });
  await page.goto(`${fixture.base}/#${options.direct ? "bot-chat" : "bots/release-bot/chat"}`);
  if (!options.openGate) await page.getByRole("textbox", { name: "Message Moyai", exact: true }).waitFor();
  return { page, state, input: page.getByRole("textbox", { name: "Message Moyai", exact: true }) };
}

for (const width of [1440, 768, 320]) test(`Shared bot uses its own admission and composer at ${width}px`, async t => {
  const { page, state, input } = await open(t, { width });
  await page.getByRole("heading", { name: "Release helper", exact: true }).waitFor();
  assert.equal(await page.getByRole("combobox", { name: "Model", exact: true }).count(), 0);
  await input.fill("/goal");
  assert.equal(await page.getByRole("listbox").count(), 0, "No personal skill/goal picker in bot chat");
  await input.fill("Check the release.");
  await input.press("Enter");
  await page.locator(".message.user").filter({ hasText: "Check the release." }).waitFor();
  assert.deepEqual(Object.keys(state.inputs[0]).sort(), ["attachments", "prompt", "request_key"]);
  assert.equal(state.inputs.length, 1);
  assert.deepEqual(state.inputPaths, ["/api/bots/release-bot/sessions/bot-chat/messages"]);
  assert.equal((await input.innerText()).trim(), "");
  assert.equal(await page.getByRole("link", { name: "Bot settings", exact: true }).count(), 1);
  assert.equal(await page.getByRole("link", { name: "Needs you", exact: true }).getAttribute("href"), "#bots/release-bot/inbox");
  assert.equal(await page.getByRole("button", { name: "Send now", exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(state.unexpected, []);
});

for (const parked of [false, true]) for (const original of [undefined, "question-a"]) test(`A direct bot chat retains its ${original ?? "ordinary message"} draft and retry key when a new ${parked ? "parked" : "active"} question arrives`, async t => {
  const { page, state, input } = await open(t, { direct: true });
  async function ask(id) {
    if (parked) {
      state.botQuestions = [question(id)];
      Object.assign(state.session, { status: "running", active_turn: "worker" });
      if (!state.turns.some(turn => turn.id === "worker")) state.turns.push({ id: "worker", actor_id: "other", status: "running", connections: [], usage: {} });
    }
    else Object.assign(state.session, { status: "waiting", active_turn: id });
    state.turns.unshift({ id, actor_id: "viewer", status: "waiting", connections: [], usage: {} });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  }
  if (original) { await ask(original); await page.getByRole("button", { name: "Answer question", exact: true }).waitFor(); }
  state.dropNextResponse = true;
  await input.fill("Retry the release check.");
  await input.press("Enter");
  await page.locator('.composer-wrap [role="alert"]').waitFor();
  assert.equal(await input.innerText(), "Retry the release check.");
  await ask("question-b");
  await page.getByText(original ? /This draft is for an earlier question/ : parked ? /New messages will be queued separately/ : /This draft will be queued/).waitFor();
  await input.press("Enter");
  await input.filter({ hasText: "Retry the release check." }).waitFor({ state: "hidden" });
  if (!original) await page.getByLabel("Queued messages").getByText("Retry the release check.", { exact: true }).waitFor();
  assert.equal(state.inputs[0].request_key, state.inputs[1].request_key);
  assert.deepEqual(state.inputs.map(body => body.reply_to), [original, original]);
  assert.equal(state.opens, 0);
  assert.deepEqual(state.unexpected, []);
});

for (const width of [1440, 768, 320]) test(`Parked question forms settle independently and preserve drafts outside the queue at ${width}px`, async t => {
  const { page, state, input } = await open(t, { width });
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const cards = page.getByRole("region", { name: "Questions for you", exact: true });
  Object.assign(state.session, { status: "running", active_turn: "worker" });
  state.turns.push({ id: "worker", actor_id: "other", status: "running", connections: [], usage: {} });
  state.botQuestions = [question("form-only", false)]; await refresh();
  await cards.getByText("Reply to form-only?", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Answer question", exact: true }).count(), 0);
  state.botQuestions = [question("first")]; state.moreBotQuestions = true; await refresh();
  const overflow = page.getByRole("link", { name: "View all in Needs you", exact: true }); await overflow.waitFor();
  assert.equal(await overflow.getAttribute("href"), "#bots/release-bot/inbox?view=all");
  assert.equal(await page.getByRole("button", { name: "Answer question", exact: true }).count(), 0);
  await input.fill("Queued independently"); await input.press("Enter");
  await page.getByLabel("Queued messages").getByText("Queued independently", { exact: true }).waitFor();
  assert.equal(state.inputs[0].reply_to, undefined);
  assert.equal(await page.getByLabel("Queued messages").locator(".question-form").count(), 0);
  state.botQuestions.push(question("second")); state.moreBotQuestions = false; await refresh();
  await cards.getByText("Reply to second?", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Answer question", exact: true }).count(), 0);
  state.botQuestions = [question("first")]; await refresh();
  await cards.getByText("Reply to second?", { exact: true }).waitFor({ state: "hidden" });
  await input.fill("Keep my first answer draft.");
  state.botQuestions.push(question("second")); state.moreBotQuestions = true; await refresh();
  const first = cards.locator('[data-bot-question-turn="first"]'), second = cards.locator('[data-bot-question-turn="second"]');
  const custom = second.getByRole("textbox", { name: "Custom answer for Choice", exact: true });
  await custom.fill("Keep the second form draft.");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  state.answerRefreshError = true;
  await first.getByRole("button", { name: "Yes", exact: true }).click();
  await page.getByText(/This question was already answered/).waitFor();
  await custom.press("Enter"); await second.getByRole("alert").waitFor();
  assert.deepEqual(state.answers.map(answer => [answer.turn_id, answer.answers[answer.turn_id].answers[0].custom_answer]),
    [["first", null], ["second", "Keep the second form draft."]]);
  for (const form of await cards.locator("form").all()) await form.evaluate(node => node.requestSubmit());
  assert.equal(state.answers.length, 2);
  await input.press("Enter"); assert.equal(state.inputs.length, 1);
  await page.getByRole("button", { name: "Queue as a separate message", exact: true }).click();
  await input.filter({ hasText: "Keep my first answer draft." }).waitFor({ state: "hidden" });
  assert.deepEqual([state.inputs[1].reply_to, state.inputs[1].prompt], [undefined, "Keep my first answer draft."]);
});

test("Pause disables new work without dropping the draft; use revocation clears the chat", async t => {
  const { page, state, input } = await open(t);
  await input.fill("A preserved draft.");
  state.bot.state = "paused";
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByRole("status").filter({ hasText: "This bot is paused" }).waitFor();
  assert.equal(await input.getAttribute("contenteditable"), "false");
  assert.equal(await input.innerText(), "A preserved draft.");
  state.bot.state = "active";
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.waitForFunction(() => document.querySelector('[contenteditable="true"]'));
  assert.equal(await input.innerText(), "A preserved draft.");
  state.status = 403; state.sessionStatus = 403;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await input.waitFor({ state: "hidden" });
  assert.equal((await page.locator("body").innerText()).includes("A preserved draft."), false);
  assert.equal(state.inputs.length, 0);
});

for (const theme of ["dark", "light"]) for (const width of [1440, 768, 320]) test(`Account consent selects the requested account and requires fresh review at ${width}px in ${theme}`, async t => {
  const { page, state, input } = await open(t, { width, theme });
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const calls = [], reads = [];
  let revision = 1;
  const request = { turn_id: "consent-turn", can_reply_with_text: false, pending: { approvals: [], questions: [], metadata: {},
    calls: [{ tool_call_id: "account-call", tool_name: "request_bot_account", args: {} }],
    account_request: { provider: "github", reason: "Read the private release notes.", connection_id: "requested" } } };
  await page.route(/\/api\/bots\/release-bot\/connections$/, route => {
    reads.push("grants"); return route.fulfill({ json: { bot_id: state.bot.id, revision, can_add: false,
      can_give_personal: true, personal_connection_kinds: ["github", "slack"], items: [] } });
  });
  await page.route(/\/api\/connections$/, route => {
    reads.push("accounts"); return route.fulfill({ json: ["requested", "different", "slack"].map(id => ({
      id, name: id, owner_id: "viewer", kind: id === "slack" ? "slack" : "github", enabled: true, shared: false,
      read_only: true, revision: 4, policy: { require_approval: true, allowed_tools: null }, source: null, attention: null,
    })) });
  });
  await page.route(/\/api\/bots\/release-bot\/sessions\/bot-chat\//, route => {
    const body = route.request().postDataJSON();
    if (!body?.action) return route.fallback();
    calls.push(body);
    if (body.revision !== revision) return route.fulfill({ status: 409, json: { detail: "Bot changed." } });
    state.sessionStatus = 503;
    return route.fulfill({ json: { status: "granted", turn_id: "resumed" } });
  });
  state.botQuestions = [request]; await refresh();
  const card = page.getByRole("region", { name: "Account access requested", exact: true });
  await card.getByText(/Read the private release notes/).waitFor();
  await input.fill("Yes, please."); await input.press("Enter");
  await page.locator(".message.user").filter({ hasText: "Yes, please." }).waitFor();
  assert.equal(state.inputs[0].reply_to, undefined); assert.deepEqual(calls, []); assert.deepEqual(reads, []);
  await card.getByRole("button", { name: "Review account access" }).click();
  const dialog = page.getByRole("dialog", { name: "Give personal read access" });
  async function select() {
    await dialog.getByRole("combobox").click();
    assert.deepEqual(await page.getByRole("option").allTextContents(), ["requested · github"]);
    await page.getByRole("option", { name: "requested · github" }).click();
    await dialog.getByRole("checkbox", { name: "I understand", exact: false }).check();
  }
  await select(); await refresh();
  assert.deepEqual(reads, ["grants", "accounts"]);
  await dialog.getByText(/Bot members can see the connection name/).waitFor();
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
  revision++;
  await dialog.getByRole("button", { name: "Grant access", exact: true }).click();
  await dialog.getByRole("button", { name: "Review latest connections" }).click();
  assert.equal(await dialog.getByRole("button", { name: "Grant access" }).isEnabled(), false);
  await select(); await dialog.getByRole("button", { name: "Grant access" }).click();
  await dialog.waitFor({ state: "hidden" }); await page.getByText("Decision sent.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Refresh request" }).click();
  assert.deepEqual(calls, [1, 2].map(revision => ({ action: "grant", tool_call_id: "account-call", revision,
    connection_id: "requested", connection_revision: 4, acknowledge_access: true })));
  state.sessionStatus = 200; state.botQuestions = []; await refresh();
  await page.getByText("Decision sent.", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(await page.getByText(/Read the private release notes/).count(), 0);
});

test("Managed child replies use their own bot session endpoint and retain human attribution", async t => {
  const { page, state, input } = await open(t, { role: "child", direct: true });
  await input.fill("Explain your result.");
  await input.press("Enter");
  await page.locator(".message.user").filter({ hasText: "Explain your result." }).waitFor();
  assert.deepEqual(state.inputPaths, ["/api/bots/release-bot/sessions/bot-chat/messages"]);
  assert.deepEqual(Object.keys(state.inputs[0]).sort(), ["attachments", "prompt", "request_key"]);
  assert.deepEqual(state.unexpected, []);
});

test("An older bot generation is readable but cannot receive a new follow-up", async t => {
  const { page, state, input } = await open(t, { role: "child", readOnly: true, direct: true });
  await page.getByRole("link", { name: "Open bot chat", exact: true }).waitFor();
  assert.equal(await input.getAttribute("contenteditable"), "false");
  assert.equal(await page.getByRole("button", { name: "Send message", exact: true }).isEnabled(), false);
  assert.deepEqual(state.unexpected, []);
});

test("Navigating away while bot chat opens rejects the late response", async t => {
  let release;
  const openGate = { promise: new Promise(resolve => { release = resolve; }) };
  t.after(() => release());
  const { page } = await open(t, { openGate });
  await page.getByText("Opening bot conversation…", { exact: true }).waitFor();
  await page.getByRole("button", { name: "All bots", exact: true }).click();
  await page.getByRole("heading", { name: "Bots", exact: true }).waitFor();
  release();
  assert.equal(await page.getByRole("textbox", { name: "Message Moyai", exact: true }).count(), 0);
});

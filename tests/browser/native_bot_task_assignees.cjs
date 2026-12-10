// Actual React/generated-client interactions with synthetic APIs.
// Supplementary only: local app/model and genuine media proof are recorded separately.
const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
const botId = "11111111-1111-4111-8111-111111111111";
const taskId = "22222222-2222-4222-8222-222222222222";
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); await fixture?.close(); });

async function open(t, { width = 1440, theme = "dark", lookup = "email", route = "" } = {}) {
  fixture.reset();
  const state = {
    board: { bot_id: botId, name: "Release helper", visibility: "private", revision: 1,
      can_edit: true, can_share: false, can_open_bot: true, organization_available: true, assignee_lookup: lookup },
    task: { id: taskId, bot_id: botId, key: "TASK-1", number: 1, title: "Verify release",
      description: "Preserve this work.", status: "working", priority: "normal", folder: "", tags: [],
      depends_on: [], blocked_by: [], version: 4, deleted: false, claimed: true, session_id: "working-session",
      assignee: { user_id: "owner", name: "Original owner" }, created_at: "2026-12-01", updated_at: "2026-12-01" },
    reads: [], writes: [], readError: 0, writeError: 0, empty: false, nextAfter: null,
  };
  const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
  t.after(() => page.close());
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(value => localStorage.setItem("moyai-appearance", value), theme);
  await page.route(/\/api\/bots(?:\/|$|\?)/, async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    const respond = (json, status = 200) => route.fulfill({ json, status });
    if (state.readError) return respond({ detail: "Task access removed." }, state.readError);
    if (path.endsWith("/promises")) return respond({ items: [], next_before: null });
    if (path.endsWith("/tasks") && request.method() === "GET") {
      state.reads.push(Object.fromEntries(url.searchParams));
      return respond({ board: state.board, items: state.empty ? [] : [state.task], next_after: state.nextAfter });
    }
    if (path.includes("/tasks")) {
      if (request.method() === "GET") return respond(state.task);
      const body = request.postDataJSON();
      state.writes.push({ path, method: request.method(), body });
      if (state.writeError) return respond({ detail: state.writeError === 422
        ? "Choose one existing, active individual account by its exact sign-in name or user ID."
        : "This task changed. Refresh before saving." }, state.writeError);
      if (request.method() === "POST" && path.endsWith("/tasks")) {
        return respond({ ...state.task, ...body, version: 1, assignee: body.assignee ? { user_id: "teammate", name: "Teammate" } : null });
      }
      assert.equal(body.version, state.task.version);
      if (path.endsWith("/release")) {
        state.task = { ...state.task, version: state.task.version + 1, claimed: false, session_id: null };
      } else {
        state.task = { ...state.task, ...body, version: state.task.version + 1,
          assignee: Object.hasOwn(body, "assignee")
            ? body.assignee === null ? null : { user_id: "teammate", name: "Teammate" }
            : state.task.assignee };
      }
      return respond(state.task);
    }
    return respond({ items: [] });
  });
  await page.goto(`${fixture.base}/#bots/${botId}/tasks${route}`);
  await page.getByRole("heading", { name: "Release helper tasks", exact: true }).waitFor();
  await page.getByRole("button", { name: "New task", exact: true }).waitFor();
  return { page, state };
}

async function details(page) {
  await page.getByRole("button", { name: "TASK-1 · Verify release", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Task details" });
  await dialog.getByLabel("Title", { exact: true }).waitFor();
  return dialog;
}

test("an unrelated edit omits assignee and preserves the person and session", async t => {
  const { page, state } = await open(t);
  const dialog = await details(page);
  await dialog.getByRole("textbox", { name: "Notes", exact: true }).fill("Updated review evidence.");
  await dialog.getByRole("button", { name: "Save task", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(state.writes.length, 1);
  assert.equal(Object.hasOwn(state.writes[0].body, "assignee"), false);
  assert.equal(state.task.assignee.user_id, "owner");
  assert.equal(state.task.session_id, "working-session");
});

test("assign, unassign and release a session remain separate operations", async t => {
  const { page, state } = await open(t);
  let dialog = await details(page);
  await dialog.getByRole("button", { name: "Change assignee", exact: true }).click();
  await dialog.getByLabel("Assignee sign-in email", { exact: true }).fill("teammate@example.test");
  await dialog.getByRole("button", { name: "Save task", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(state.writes[0].body.assignee, { username: "teammate@example.test" });
  assert.equal(state.task.session_id, "working-session");
  dialog = await details(page);
  await dialog.getByRole("button", { name: "Unassign", exact: true }).click();
  await dialog.getByRole("button", { name: "Save task", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(state.writes[1].body.assignee, null);
  assert.equal(state.task.session_id, "working-session");
  dialog = await details(page);
  await dialog.getByRole("button", { name: "Release session", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(state.writes[2].path.endsWith("/release"), true);
  assert.equal(Object.hasOwn(state.writes[2].body, "assignee"), false);
});

test("standalone creation accepts an exact sign-in name without account discovery", async t => {
  const { page, state } = await open(t, { lookup: "username" });
  await page.getByRole("button", { name: "New task", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New task" });
  await dialog.getByLabel("Title", { exact: true }).fill("Follow up");
  await dialog.getByRole("button", { name: "Assign person", exact: true }).click();
  assert.equal(await dialog.getByRole("button", { name: "Create task", exact: true }).isEnabled(), false);
  await dialog.getByLabel("Assignee sign-in name", { exact: true }).fill("local-teammate");
  await dialog.getByRole("button", { name: "Create task", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(state.writes[0].body.assignee, { username: "local-teammate" });
  assert.equal(state.writes.length, 1);
});

for (const [lookup, label, example] of [
  ["email", "Assignee sign-in email", "person@example.com"],
  ["gateway_user_id", "Assignee LiteLLM Gateway user ID", "Exact user ID"],
  ["username", "Assignee sign-in name", "Exact sign-in name"],
]) test(`a deployment that finds people by ${lookup} asks for exactly that assignee`, async t => {
  const { page } = await open(t, { lookup });
  await page.getByRole("button", { name: "New task", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New task" });
  await dialog.getByRole("button", { name: "Assign person", exact: true }).click();
  assert.equal(await dialog.getByLabel(label, { exact: true }).getAttribute("placeholder"), example);
});

test("assignee filters are exclusive, reset pagination and survive other filters", async t => {
  const { page, state } = await open(t, { route: "?after=7&status=working" });
  const filter = page.getByRole("combobox", { name: "Filter by assignee", exact: true });
  await filter.click();
  await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname.endsWith("/tasks") && url.searchParams.get("assigned_to") === "me";
    }),
    page.getByRole("option", { name: "Assigned to me", exact: true }).click(),
  ]);
  await page.waitForURL(/assigned_to=me/);
  await page.getByRole("button", { name: "New task", exact: true }).waitFor();
  assert.equal(state.reads.at(-1).assigned_to, "me");
  assert.equal(state.reads.at(-1).after, "0");
  assert.equal(state.reads.at(-1).status, "working");
  assert.equal(state.reads.at(-1).unassigned, undefined);
  await filter.click();
  await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname.endsWith("/tasks") && url.searchParams.get("assigned_to") === "owner";
    }),
    page.getByRole("option", { name: "Original owner", exact: true }).click(),
  ]);
  await page.waitForURL(/assigned_to=owner/);
  await page.getByRole("button", { name: "New task", exact: true }).waitFor();
  state.nextAfter = 9;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  const next = page.getByRole("link", { name: "Next tasks", exact: true });
  await next.waitFor();
  assert.match(await next.getAttribute("href"), /assigned_to=owner/);
  state.empty = true;
  await filter.click();
  await page.getByRole("option", { name: "Unassigned", exact: true }).click();
  await page.getByRole("heading", { name: "No matching tasks", exact: true }).waitFor();
  assert.equal(state.reads.at(-1).unassigned, "true");
  assert.equal(state.reads.at(-1).assigned_to, undefined);
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await page.waitForURL(new RegExp(`/\\#bots/${botId}/tasks$`));
});

test("a rejected assignment retains its draft; revoked access clears the dialog", async t => {
  const { page, state } = await open(t);
  const dialog = await details(page);
  await dialog.getByRole("button", { name: "Change assignee", exact: true }).click();
  await dialog.getByLabel("Assignee sign-in email", { exact: true }).fill("teammate@example.test");
  state.writeError = 422;
  await dialog.getByRole("button", { name: "Save task", exact: true }).click();
  await dialog.getByRole("alert").filter({ hasText: "Choose one existing" }).waitFor();
  assert.equal(await dialog.getByLabel("Assignee sign-in email", { exact: true }).inputValue(), "teammate@example.test");
  state.writeError = 409;
  await dialog.getByRole("button", { name: "Save task", exact: true }).click();
  await dialog.getByRole("alert").filter({ hasText: "This task changed" }).waitFor();
  assert.equal(await dialog.getByLabel("Assignee sign-in email", { exact: true }).inputValue(), "teammate@example.test");
  state.readError = 403;
  await dialog.getByRole("button", { name: "Save task", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByRole("alert").filter({ hasText: "Your access changed" }).waitFor();
  assert.equal(await page.getByText("Original owner", { exact: true }).count(), 0);
});

for (const width of [320, 768, 1440]) for (const theme of ["light", "dark"]) {
  test(`assignee controls stay within the dialog at ${width}px ${theme}`, async t => {
    const { page } = await open(t, { width, theme });
    const dialog = await details(page);
    await dialog.getByRole("button", { name: "Change assignee", exact: true }).click();
    await dialog.getByLabel("Assignee sign-in email", { exact: true }).fill("teammate@example.test");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    await dialog.getByRole("button", { name: "Keep current assignee", exact: true }).click();
    assert.equal(await dialog.getByLabel("Assignee sign-in email", { exact: true }).count(), 0);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
  });
}

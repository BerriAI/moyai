// Actual React against synthetic APIs; supplementary presentation evidence.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"), path = require("node:path");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await fixture?.close(); });

async function open(t, { action = "create", width = 1440, theme = "dark", route = "bots/secret-changes?request=7", expectItem = true } = {}) {
  fixture.reset(); fixture.state.productMode = "existing";
  const state = {
    item: { id: 7, bot_id: "release-bot", bot_name: "Release helper", revision: 1, bot_revision: 3,
      request: { action, key: "RELEASE_API_KEY", reason: "Connect the service for your requested task." },
      state: "pending", status: "Waiting for a configurer to review this key change.",
      expires_at: "2026-12-10T00:00:00Z", can_decide: true, continuation: null },
    readStatus: 200, writeStatus: 200, reads: [], writes: [], otherReads: [],
  };
  const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.addInitScript(value => localStorage.setItem("moyai-appearance", value), theme);
  await page.route(/\/api\//, async route => {
    const req = route.request(), url = new URL(req.url()), pathname = url.pathname;
    const json = (body, status = 200) => route.fulfill({ json: body, status });
    if (/^\/api\/bot-secret-changes\/\d+$/.test(pathname)) {
      state.reads.push(pathname);
      if (state.readStatus !== 200) return json({ detail: "This request is unavailable." }, state.readStatus);
      return pathname === `/api/bot-secret-changes/${state.item.id}` ? json(state.item) : json({ detail: "Not found." }, 404);
    }
    if (/^\/api\/bot-secret-changes\/\d+\/decide$/.test(pathname)) {
      const body = req.postDataJSON();
      state.writes.push({ path: pathname, body });
      if (state.writeStatus !== 200) return json({ detail: "This request changed. Review it again." }, state.writeStatus);
      state.item = { ...state.item, revision: 2, can_decide: false,
        state: body.decision === "save" ? "saved" : "declined",
        continuation: body.decision === "save" ? "pending" : null,
        status: body.decision === "save" ? "The key change is saved. Waiting for existing work to settle." : "A configurer declined the request." };
      return json(state.item);
    }
    if (pathname.includes("secret-grants") || pathname.includes("bot-secret-requests")) state.otherReads.push(pathname);
    return route.fallback();
  });
  await page.goto(fixture.base + "/#" + route);
  await page.getByRole("heading", { name: "Bot key request", exact: true }).waitFor();
  if (expectItem) await page.getByRole("button", { name: "Review key change", exact: true }).waitFor();
  return { page, state };
}

async function review(page) {
  await page.getByRole("button", { name: "Review key change", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  return dialog;
}

for (const action of ["create", "replace", "remove"]) {
  test(`${action}: configurer reviews audience and submits once through the generated client`, async t => {
    const { page, state } = await open(t, { action });
    const dialog = await review(page);
    const submit = dialog.getByRole("button", { name: action === "remove" ? "Remove key" : "Save key", exact: true });
    assert.equal(await submit.isEnabled(), false);
    if (action !== "remove") {
      const input = dialog.getByLabel(action === "replace" ? "Replacement value" : "Value", { exact: true });
      assert.equal(await input.getAttribute("type"), "password");
      await input.fill("synthetic-secure-form-value");
      assert.equal(await submit.isEnabled(), false);
    } else {
      assert.equal(await dialog.locator('input[type="password"]').count(), 0);
      await dialog.getByText("Commands already running may finish.", { exact: false }).waitFor();
    }
    await dialog.getByRole("checkbox", { name: "I understand this affects", exact: false }).check();
    await submit.click(); await dialog.waitFor({ state: "detached" });
    await page.getByText("The key change is saved.", { exact: false }).waitFor();
    assert.deepEqual(state.writes, [{ path: "/api/bot-secret-changes/7/decide", body: {
      revision: 1, bot_revision: 3, decision: "save", acknowledge_access: true,
      value: action === "remove" ? null : "synthetic-secure-form-value",
    } }]);
    assert.equal(await page.getByText("synthetic-secure-form-value", { exact: false }).count(), 0);
    assert.deepEqual(state.otherReads, []);
  });
}

test("declining discards any typed value and does not need audience approval", async t => {
  const { page, state } = await open(t);
  const dialog = await review(page);
  await dialog.getByLabel("Value", { exact: true }).fill("synthetic-discarded-value");
  await dialog.getByRole("button", { name: "Decline request" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal(state.writes.length, 1);
  assert.deepEqual(state.writes[0].body, {
    revision: 1, bot_revision: 3, decision: "decline", acknowledge_access: false, value: null,
  });
});

test("a stale decision refreshes, disables the old review and never retries its value", async t => {
  const { page, state } = await open(t);
  const dialog = await review(page);
  await dialog.getByLabel("Value", { exact: true }).fill("synthetic-stale-value");
  await dialog.getByRole("checkbox").check();
  state.item.bot_revision++; state.writeStatus = 409;
  await dialog.getByRole("button", { name: "Save key", exact: true }).click();
  await dialog.getByText("This request changed. Close this dialog", { exact: false }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Save key", exact: true }).isEnabled(), false);
  assert.equal(state.writes.length, 1);
});

test("permission loss clears the form and value; opening the link never grants access", async t => {
  const { page, state } = await open(t);
  assert.deepEqual(state.writes, []);
  const dialog = await review(page);
  await dialog.getByLabel("Value", { exact: true }).fill("synthetic-revoked-value");
  state.readStatus = 403;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("alert").filter({ hasText: "This request is unavailable." }).waitFor();
  assert.equal(await page.getByText("RELEASE_API_KEY", { exact: false }).count(), 0);
  assert.deepEqual(state.writes, []);
});

for (const status of [403, 404]) {
  test(`a late successful read cannot restore a key request after a ${status} mutation denial`, async t => {
    const { page, state } = await open(t);
    const dialog = await review(page);
    await dialog.getByLabel("Value", { exact: true }).fill("synthetic-revoked-value");
    await dialog.getByRole("checkbox").check();
    const snapshot = structuredClone(state.item);
    let release, delivered;
    const gate = new Promise(resolve => { release = resolve; });
    const finished = new Promise(resolve => { delivered = resolve; });
    t.after(() => release());
    const detail = /\/api\/bot-secret-changes\/7$/;
    await page.route(detail, async route => {
      await gate;
      await route.fulfill({ json: snapshot });
      delivered();
    });
    const failures = [];
    page.on("requestfailed", request => failures.push(request));
    const reading = page.waitForRequest(request => detail.test(request.url()));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    const pending = await reading;
    state.writeStatus = status;
    await dialog.getByRole("button", { name: "Save key", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    const denial = page.getByRole("alert").filter({ hasText: "Your access changed." });
    await denial.waitFor();
    release();
    await finished;
    await page.waitForTimeout(150);
    assert.equal(await denial.count(), 1);
    assert.equal(await page.getByText("RELEASE_API_KEY", { exact: false }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Review key change" }).count(), 0);
    assert.ok(failures.includes(pending), "invalidating access aborts the old read");
    assert.equal(state.writes.length, 1);
    await page.unroute(detail);
    state.writeStatus = 200;
    await page.getByRole("button", { name: "Try again" }).click();
    const reopened = await review(page);
    assert.equal(await reopened.getByLabel("Value", { exact: true }).inputValue(), "");
    assert.equal(state.writes.length, 1, "retrying the read must not replay the mutation");
  });
}

test("changing the linked request drops the previous secure form", async t => {
  const { page, state } = await open(t);
  const dialog = await review(page);
  await dialog.getByLabel("Value", { exact: true }).fill("synthetic-route-value");
  state.item = { ...state.item, id: 8, request: { ...state.item.request, key: "OTHER_API_KEY" } };
  await page.evaluate(() => { location.hash = "bots/secret-changes?request=8"; });
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("heading", { name: "Add OTHER_API_KEY" }).waitFor();
  const next = await review(page);
  assert.equal(await next.getByLabel("Value", { exact: true }).inputValue(), "");
  assert.deepEqual(state.writes, []);
});

for (const request of ["", "-1", "1.5", "9007199254740992", "not-a-number"]) {
  test(`invalid exact-request link ${request || "(empty)"} loads no catalog or other request`, async t => {
    const { page, state } = await open(t, { route: "bots/secret-changes?request=" + request, expectItem: false });
    await page.getByRole("alert").filter({ hasText: "This key request link is invalid." }).waitFor();
    assert.deepEqual(state.reads, []); assert.deepEqual(state.otherReads, []); assert.deepEqual(state.writes, []);
  });
}

for (const width of [1440, 768, 320]) for (const theme of ["light", "dark"]) {
  test(`secure review ${width}px ${theme}: labels, focus, cancellation and overflow`, async t => {
    const { page, state } = await open(t, { width, theme });
    await page.getByRole("heading", { name: "Bot key request", exact: true }).and(page.locator(":focus")).waitFor();
    const dialog = await review(page);
    await dialog.getByLabel("Value", { exact: true }).fill("synthetic-ui-value");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]')), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true);
    const directory = process.env.MOYAI_UI_EVIDENCE;
    if (directory) {
      await fs.mkdir(directory, { recursive: true });
      await page.screenshot({ path: path.join(directory, `synthetic-bot-key-review-${width}-${theme}.png`), fullPage: true });
    }
    await page.keyboard.press("Escape"); await dialog.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Review key change" }).and(page.locator(":focus")).waitFor({ timeout: 5000 });
    const reopened = await review(page);
    assert.equal(await reopened.getByLabel("Value", { exact: true }).inputValue(), "");
    assert.deepEqual(state.writes, []);
  });
}

// Real React with synthetic APIs. Supplementary presentation checks, not provider E2E.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await fixture?.close(); });

async function open(t, {
  width = 1440, theme = "dark", productMode = "existing",
  route = "bots/personal-access", readStatus = 200, expectRequest = true,
} = {}) {
  fixture.reset();
  fixture.state.productMode = productMode;
  const state = {
    item: { id: 7, bot_id: "private-release", bot_name: "Release helper", bot_revision: 3,
      revision: 1, state: "pending", capability: { provider: "generic", name: "release-token", format: "env", env_var: "" },
      reason: "Publish the release you requested.", status: "Waiting for your personal access.",
      expires_at: "2026-12-09T08:00:00Z", slack_required: true, can_decide: true,
      choices: [{ id: "personal-key", label: "My release key", revision: 2 }], choices_truncated: false },
    grants: [{ id: "grant-one", bot_id: "former-bot", label: "Previous bot access", giver_id: "viewer",
      revision: 4, status: "available", slack_allowed: false, can_revoke: true }],
    writes: [], status: 200, readStatus, pages: [], requestReads: 0, detailReads: [], resolved: null,
  };
  const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.addInitScript(value => localStorage.setItem("moyai-appearance", value), theme);
  await page.route(/\/api\//, async route => {
    const req = route.request(), url = new URL(req.url()), pathname = url.pathname;
    const json = (data, status = 200) => route.fulfill({ json: data, status });
    if (pathname === "/api/bot-secret-requests") {
      state.requestReads++;
      if (state.readStatus !== 200) return json({ detail: "Your access changed." }, state.readStatus);
      return json({ items: state.item ? [state.item] : [], next_cursor: null });
    }
    if (/^\/api\/bot-secret-requests\/\d+$/.test(pathname)) {
      state.detailReads.push(pathname);
      if (state.readStatus !== 200) return json({ detail: "Personal access request not found." }, state.readStatus);
      const item = state.item || state.resolved;
      if (!item || pathname !== `/api/bot-secret-requests/${item.id}`) {
        return json({ detail: "Personal access request not found." }, 404);
      }
      return json(item);
    }
    if (/\/api\/bot-secret-requests\/7\/(give|decline)$/.test(pathname)) {
      state.writes.push({ path: pathname, body: req.postDataJSON() });
      if (state.status !== 200) return json({ detail: "This request changed. Review it again." }, state.status);
      const response = { ...state.item, state: pathname.endsWith("/give") ? "ready" : "declined",
        can_decide: false, revision: 2, choices: [],
        status: pathname.endsWith("/give") ? "Access approved; waiting for existing bot work to settle." : "The requester declined personal access." };
      state.resolved = response;
      state.item = null;
      return json(response);
    }
    if (pathname === "/api/bot-secret-grants/given") {
      state.pages.push(url.searchParams.get("after"));
      return json({ items: state.grants, next_cursor: null });
    }
    if (pathname.endsWith("/secret-grants/grant-one/revoke")) {
      state.writes.push({ path: pathname, body: req.postDataJSON() });
      const result = { ...state.grants[0], revision: 5, status: "revoked", can_revoke: false };
      state.grants = [];
      return json(result);
    }
    return route.fallback();
  });
  await page.goto(fixture.base + "/#" + route);
  await page.getByRole("heading", { name: "Personal bot access", exact: true }).waitFor();
  if (productMode === "existing" && expectRequest) await page.getByRole("button", { name: "Review personal access" }).waitFor();
  return { page, state };
}

async function review(page) {
  await page.getByRole("button", { name: "Review personal access" }).click();
  const dialog = page.getByRole("dialog", { name: "Give personal access?" });
  await dialog.getByRole("combobox", { name: "Your secret" }).click();
  await page.getByRole("option", { name: "My release key" }).click();
  return dialog;
}

test("giver reviews the exact key and Slack audience before one generated SDK write", async t => {
  const { page, state } = await open(t);
  const dialog = await review(page);
  const give = dialog.getByRole("button", { name: "Give access", exact: true });
  assert.equal(await give.isEnabled(), false);
  await dialog.getByRole("checkbox", { name: "I understand that people", exact: false }).check();
  assert.equal(await give.isEnabled(), false);
  await dialog.getByRole("checkbox", { name: "Allow use in Slack", exact: false }).check();
  await give.click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(state.writes, [{ path: "/api/bot-secret-requests/7/give", body: {
    revision: 1, bot_revision: 3, secret_id: "personal-key", secret_revision: 2,
    acknowledge_access: true, slack_allowed: true,
  } }]);
});

test("a stale decision refreshes without retrying or silently approving new revisions", async t => {
  const { page, state } = await open(t);
  const dialog = await review(page);
  await dialog.getByRole("checkbox", { name: "I understand that people", exact: false }).check();
  await dialog.getByRole("checkbox", { name: "Allow use in Slack", exact: false }).check();
  state.status = 409; state.item.bot_revision++;
  await dialog.getByRole("button", { name: "Give access", exact: true }).click();
  await dialog.getByText("This request or secret changed.", { exact: false }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Give access", exact: true }).isEnabled(), false);
  assert.equal(state.writes.length, 1);
});

test("permission loss clears the open request and its selected credential", async t => {
  const { page, state } = await open(t);
  const dialog = await review(page);
  state.readStatus = 403;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("alert").filter({ hasText: "Your access changed." }).waitFor();
  assert.equal(await page.getByText("Release helper · release-token", { exact: true }).count(), 0);
  assert.equal(await page.getByText("My release key", { exact: true }).count(), 0);
  assert.equal(state.writes.length, 0);
});

test("giver can remove a grant from the global page without opening its former bot", async t => {
  const { page, state } = await open(t);
  await page.getByRole("button", { name: "Remove access", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Remove personal access?" });
  await dialog.getByRole("button", { name: "Remove grant" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(state.writes, [{ path: "/api/bots/former-bot/secret-grants/grant-one/revoke", body: { revision: 4 } }]);
  await page.getByText("No personal secret grants on this page.").waitFor();
});

test("cancelling revocation restores focus to the selected grant among multiple grants", async t => {
  const { page, state } = await open(t);
  state.grants.push({ ...state.grants[0], id: "grant-two", label: "Another grant" });
  await page.getByRole("button", { name: "Refresh access", exact: true }).click();
  await page.getByText("Another grant", { exact: true }).waitFor();
  const trigger = page.getByRole("button", { name: "Remove access", exact: true }).first();
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Remove personal access?" });
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  await trigger.and(page.locator(":focus")).waitFor({ timeout: 5000 });
  assert.deepEqual(state.writes, []);
});

test("standalone shows availability without loading personal access catalogs", async t => {
  const { page, state } = await open(t, { productMode: "standalone" });
  await page.getByRole("status").filter({ hasText: "Personal access sharing is available in workspace installations." }).waitFor();
  assert.equal(state.requestReads, 0);
  assert.deepEqual(state.pages, []);
});

test("a Slack link loads only its exact request and retains the resolved outcome", async t => {
  const { page, state } = await open(t, { route: "bots/personal-access?request=7" });
  assert.equal(state.requestReads, 0);
  assert.deepEqual(state.pages, []);
  assert.deepEqual(state.detailReads, ["/api/bot-secret-requests/7"]);
  assert.deepEqual(state.writes, []);
  const dialog = await review(page);
  await dialog.getByRole("checkbox", { name: "I understand that people", exact: false }).check();
  await dialog.getByRole("checkbox", { name: "Allow use in Slack", exact: false }).check();
  await dialog.getByRole("button", { name: "Give access", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("status").filter({ hasText: "Access approved;" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Review personal access" }).count(), 0);
  assert.equal(state.writes.length, 1);
  await page.getByRole("link", { name: "All personal access" }).click();
  await page.getByRole("heading", { name: "Access requests for you" }).waitFor();
});

test("a different signed-in user receives no request metadata from a Slack link", async t => {
  const { page, state } = await open(t, {
    route: "bots/personal-access?request=7", readStatus: 404, expectRequest: false,
  });
  await page.getByRole("alert").filter({ hasText: "Personal access request not found." }).waitFor();
  assert.equal(await page.getByText("Release helper", { exact: false }).count(), 0);
  assert.equal(state.requestReads, 0);
  assert.deepEqual(state.pages, []);
  assert.deepEqual(state.writes, []);
});

test("changing the linked request clears the previous open decision", async t => {
  const { page, state } = await open(t, { route: "bots/personal-access?request=7" });
  await review(page);
  await page.evaluate(() => { location.hash = "bots/personal-access?request=8"; });
  await page.getByRole("dialog").waitFor({ state: "detached" });
  await page.getByRole("alert").filter({ hasText: "Personal access request not found." }).waitFor();
  assert.equal(await page.getByText("My release key", { exact: true }).count(), 0);
  assert.equal(await page.getByText("Release helper · release-token", { exact: true }).count(), 0);
  assert.deepEqual(state.writes, []);
});

for (const request of ["0", "-1", "7extra", "", "9007199254740992"]) {
  test(`an invalid request link (${request || "empty"}) never falls back to a personal catalog`, async t => {
    const { page, state } = await open(t, {
      route: `bots/personal-access?request=${request}`, expectRequest: false,
    });
    await page.getByRole("alert").filter({ hasText: "This access request link is invalid." }).waitFor();
    assert.equal(state.requestReads, 0);
    assert.deepEqual(state.detailReads, []);
    assert.deepEqual(state.pages, []);
  });
}

for (const width of [1440, 768, 320]) for (const theme of ["light", "dark"]) {
  test(`personal access dialog ${width}px ${theme}: keyboard, overflow and screenshot`, async t => {
    const { page } = await open(t, { width, theme });
    const dialog = await review(page);
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]')), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true);
    const directory = process.env.MOYAI_UI_EVIDENCE;
    if (directory) {
      await fs.mkdir(directory, { recursive: true });
      await page.screenshot({ path: path.join(directory, `synthetic-personal-access-${width}-${theme}.png`), fullPage: true });
    }
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Review personal access" }).and(page.locator(":focus")).waitFor({ timeout: 5000 });
  });
  test(`linked request ${width}px ${theme}: focus, overflow and screenshot`, async t => {
    const { page } = await open(t, { width, theme, route: "bots/personal-access?request=7" });
    await page.getByRole("heading", { name: "Personal bot access", exact: true }).and(page.locator(":focus")).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const directory = process.env.MOYAI_UI_EVIDENCE;
    if (directory) {
      await fs.mkdir(directory, { recursive: true });
      await page.screenshot({ path: path.join(directory, `synthetic-linked-personal-access-${width}-${theme}.png`), fullPage: true });
    }
  });
}

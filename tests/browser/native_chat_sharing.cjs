// Exercise the real chat shell and membership controls with a deterministic directory.
const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
let browser, fixture;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await fixture?.close(); });

for (const width of [320, 768, 1440]) {
  test(`create and share a restricted chat at ${width}px`, async t => {
    fixture.reset();
    const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    t.after(() => page.close());
    const writes = [];
    let releaseSearch;
    const searchGate = new Promise(resolve => { releaseSearch = resolve; });
    t.after(() => releaseSearch());
    let role = "owner";
    const owner = { id: "viewer", name: "Owner", username: "owner@example.test", role: "owner", revision: 0 };
    const teammate = { id: "alex", name: "Alex", username: "alex@example.test", revision: 0 };
    const members = [owner, { id: "earlier", name: "Earlier", username: "", role: "viewer", revision: 0 }];
    await page.route(/\/api\/sessions(?:\/|$|\?)/, async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === "/api/sessions" && request.method() === "POST") {
        assert.deepEqual(request.postDataJSON(), { visibility: "restricted" });
        return route.fulfill({ json: { id: "team-chat" } });
      }
      if (path.endsWith("/sharing/people")) {
        const query = new URL(request.url()).searchParams.get("q");
        if (query === "offline") return route.fulfill({ status: 503, json: { detail: "Directory unavailable" } });
        if (query === "Alex") await searchGate;
        return route.fulfill({ json: query === "Alex" ? [teammate] : [] });
      }
      if (path.endsWith("/sharing")) {
        if (request.method() === "PUT") {
          const body = request.postDataJSON();
          writes.push(body);
          members.splice(1, members.length);
          if (body.role) members.push({ ...teammate, role: body.role, revision: body.revision + 1 });
        }
        return route.fulfill({ json: { role, members } });
      }
      if (["/api/sessions/old", "/api/sessions/team-chat"].includes(path)) {
        const restricted = path.endsWith("team-chat");
        return route.fulfill({ json: { session: { id: restricted ? "team-chat" : "old",
          title: restricted ? "Team chat" : "Original chat", model: "test-model", surface: "web", status: "idle",
          visibility: restricted ? "restricted" : "private", owner_id: owner.id, can_manage: role === "owner",
          chat_role: restricted ? role : null }, reference: { id: restricted ? "team-chat" : "old", source: "native" }, turns: [], messages: [], transcript_version: "0" } });
      }
      if (path.endsWith("/workspace")) return route.fulfill({ json: { links: [], files: [], sources: [], subagents: [] } });
      return route.fulfill({ json: [] });
    });
    await page.goto(fixture.base + "/#old");
    await page.getByRole("button", { name: "Share", exact: true }).click();
    await page.getByRole("button", { name: "Create restricted chat" }).click();
    await page.waitForURL("**/#team-chat");
    await page.getByRole("button", { name: "Share", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Share chat" });
    const find = dialog.getByLabel("Find a teammate");
    await dialog.getByText("Account unavailable", { exact: true }).waitFor();
    await find.fill("offline");
    await dialog.getByRole("alert").waitFor();
    await find.fill("a".repeat(201));
    assert.equal((await find.inputValue()).length, 200);
    await dialog.getByText("No matching teammates to add.").waitFor();
    assert.equal(await dialog.getByRole("alert").count(), 0);
    await find.fill("Alex");
    await dialog.getByText("Searching for teammates…").waitFor();
    releaseSearch();
    await dialog.getByRole("button", { name: "Add as contributor" }).click();
    await dialog.getByRole("combobox", { name: "Access for Alex" }).click();
    await page.getByRole("option", { name: "Viewer", exact: true }).click();
    await dialog.getByRole("button", { name: "Remove Alex" }).click();
    await dialog.getByRole("button", { name: "Remove Alex" }).waitFor({ state: "detached" });
    assert.deepEqual(writes.map(({ role, revision }) => [role, revision]), [["contributor", 0], ["viewer", 1], [null, 2]]);
    assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    await page.keyboard.press("Escape");
    role = "contributor";
    await page.reload();
    const input = page.getByRole("textbox", { name: "Message" });
    await input.fill("/goal");
    await page.getByText(/No matching skills/).waitFor();
    assert.equal(await page.getByRole("option", { name: /Set a goal/ }).count(), 0);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Send message" }).click();
    await page.getByText("Goals are unavailable in restricted chats.").waitFor();
    role = "viewer";
    await page.reload();
    await page.getByText("You have viewer access to this chat.").waitFor();
    assert.equal(await page.getByRole("button", { name: "Send message" }).isDisabled(), true);
  });
}

test("a denied conversation disappears from the sidebar even when an older inventory read finishes", { timeout: 45000 }, async t => {
  fixture.reset();
  const page = await browser.newPage();
  t.after(() => page.close());
  const row = { id: "team-chat", title: "Design review", source: "native", owner_id: "owner", participated: true,
    model: "test-model", surface: "web", status: "idle", visibility: "restricted", chat_role: "contributor" };
  let revoked = false, holdInventory = false, releaseInventory;
  const release = new Promise(resolve => { releaseInventory = resolve; });
  t.after(() => releaseInventory());
  await page.route(/\/api\/history\/sessions(?:\?|$)/, async route => {
    const stale = holdInventory;
    if (stale) await release;
    await route.fulfill({ json: { sessions: stale || !revoked ? [row] : [], ancestors: [], has_more: false } });
  });
  await page.route(/\/api\/sessions\/team-chat\//, route => route.fulfill({ json:
    new URL(route.request().url()).pathname.endsWith("/workspace") ? { links: [], files: [], sources: [], subagents: [] } : [] }));
  await page.route(/\/api\/sessions\/team-chat(?:\?|$)/, route => revoked
    ? route.fulfill({ status: 404, json: { detail: "Conversation not found." } })
    : route.fulfill({ json: { session: row, reference: { id: row.id, source: "native" }, turns: [], messages: [], transcript_version: "0" } }));
  await page.goto(fixture.base + "/#team-chat");
  const link = page.locator('.session-row a[href="#team-chat"]');
  await link.waitFor();
  await page.getByRole("textbox", { name: "Message" }).waitFor();
  revoked = true; holdInventory = true;
  const pending = page.waitForRequest(r => new URL(r.url()).pathname === "/api/history/sessions");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await pending;
  await page.getByText("Conversation not found.", { exact: false }).first().waitFor();
  await link.waitFor({ state: "detached" });
  const response = page.waitForResponse(r => new URL(r.url()).pathname === "/api/history/sessions");
  releaseInventory(); await response;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await link.count(), 0);
});

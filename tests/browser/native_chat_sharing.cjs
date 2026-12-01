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
    let role = "owner";
    const owner = { id: "viewer", name: "Owner", username: "owner@example.test", role: "owner", revision: 0 };
    const teammate = { id: "alex", name: "Alex", username: "alex@example.test", revision: 0 };
    const members = [owner];
    await page.route(/\/api\/sessions(?:\/|$|\?)/, async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === "/api/sessions" && request.method() === "POST") {
        assert.deepEqual(request.postDataJSON(), { visibility: "restricted" });
        return route.fulfill({ json: { id: "team-chat" } });
      }
      if (path.endsWith("/sharing/people")) return route.fulfill({ json: [teammate] });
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
    await dialog.getByLabel("Find a teammate").fill("Alex");
    await dialog.getByRole("button", { name: "Add as contributor" }).click();
    await dialog.getByRole("combobox", { name: "Access for Alex" }).click();
    await page.getByRole("option", { name: "Viewer", exact: true }).click();
    await dialog.getByRole("button", { name: "Remove Alex" }).click();
    await dialog.getByRole("button", { name: "Remove Alex" }).waitFor({ state: "detached" });
    assert.deepEqual(writes.map(({ role, revision }) => [role, revision]), [["contributor", 0], ["viewer", 1], [null, 2]]);
    assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    await page.keyboard.press("Escape");
    role = "viewer";
    await page.reload();
    await page.getByText("You have viewer access to this chat.").waitFor();
    assert.equal(await page.getByRole("button", { name: "Send message" }).isDisabled(), true);
  });
}

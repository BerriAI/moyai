// Real React form with synthetic APIs; actual PostgreSQL application proof is separate.
const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); await fixture?.close(); });

async function open(t, width = 1440, theme = "dark") {
  fixture.reset();
  const permissions = { can_use: true, can_configure: true, can_share: true };
  const bot = { id: "bot-one", owner_id: "viewer", name: "Release helper", description: "",
    avatar: "moyai", state: "active", revision: 1, permissions, shared: true,
    can_archive: true, can_manage_usage: true, can_delete: true, created_at: "2026-11-30", updated_at: "2026-11-30" };
  const state = {
    writes: [], error: 0, readError: 0,
    sharing: { bot_id: bot.id, revision: 1, member_lookup: "email", exposure: ["Existing history is shared."],
      members: [
        { user_id: "viewer", name: "Owner", username: "owner@example.test", creator: true, permissions },
        { user_id: "stable-reader", name: "Reader", username: "renamed@example.test", creator: false,
          permissions: { can_use: true, can_configure: false, can_share: false } },
      ] },
  };
  const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
  t.after(() => page.close());
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(value => localStorage.setItem("moyai-appearance", value), theme);
  await page.route(/\/api\/bots(?:\/|$|\?)/, async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path.endsWith("/access-requests") || path.endsWith("/peer-access-requests")) return route.fulfill({ json: { items: [], next_cursor: null, total: 0 } });
    if (path.endsWith("/peers")) return route.fulfill({ json: { bot_id: bot.id, revision: bot.revision, outgoing: [], incoming: [], choices: [], choices_truncated: false, can_add: false } });
    if (path.endsWith("/sharing")) {
      return route.fulfill(state.readError ? { status: state.readError, json: { detail: "Access unavailable." } }
        : { json: state.sharing });
    }
    if (request.method() === "PUT") {
      const body = request.postDataJSON();
      state.writes.push(body);
      if (state.error) return route.fulfill({ status: state.error, json: { detail: "Recipient unavailable. Review the sign-in email." } });
      if (body.user_id) {
        state.sharing.members.find(m => m.user_id === body.user_id).permissions = body.permissions;
      } else {
        state.sharing.members.push({ user_id: "new-reader", name: "New reader", username: body.username,
          creator: false, permissions: body.permissions });
      }
      state.sharing.revision++;
      return route.fulfill({ json: state.sharing });
    }
    return route.fulfill({ json: bot });
  });
  await page.goto(fixture.base + "/#bots/bot-one/sharing");
  await page.getByRole("button", { name: "Add person" }).waitFor();
  return { page, state };
}

test("new product recipient uses sign-in email and explicit history acknowledgment", async t => {
  const { page, state } = await open(t);
  await page.getByRole("button", { name: "Add person" }).click();
  const dialog = page.getByRole("dialog", { name: "Add person", exact: true });
  await dialog.getByLabel("Sign-in email", { exact: true }).fill("new@example.test");
  assert.equal(await dialog.getByRole("button", { name: "Save access" }).isEnabled(), false);
  await dialog.getByRole("checkbox", { name: "I understand this person", exact: false }).check();
  await dialog.getByRole("button", { name: "Save access" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(state.writes, [{ revision: 1, username: "new@example.test",
    permissions: { can_use: true, can_configure: false, can_share: false }, acknowledge_history: true }]);
  await page.getByText("new@example.test", { exact: true }).waitFor();
});

for (const [lookup, label, example, help] of [
  ["email", "Sign-in email", "person@example.com", "Use the email of someone who has already signed in to Moyai."],
  ["gateway_user_id", "LiteLLM Gateway user ID", "Exact user ID", "Use the user ID shown under the name of someone who has already signed in to Moyai."],
  ["username", "Moyai sign-in name", "Exact sign-in name", "Use an existing individual Moyai account."],
]) test(`a deployment that finds people by ${lookup} asks for exactly that`, async t => {
  const { page, state } = await open(t);
  state.sharing.member_lookup = lookup;
  await page.reload();
  await page.getByRole("button", { name: "Add person" }).click();
  const dialog = page.getByRole("dialog", { name: "Add person", exact: true });
  assert.equal(await dialog.getByLabel(label, { exact: true }).getAttribute("placeholder"), example);
  await dialog.getByText(help, { exact: true }).waitFor();
});

test("editing a renamed account sends its stable member ID and cannot change the recipient", async t => {
  const { page, state } = await open(t);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit access" });
  assert.equal(await dialog.getByLabel("Sign-in email", { exact: true }).getAttribute("readonly"), "");
  await dialog.getByRole("checkbox", { name: "Can configure", exact: false }).check();
  await dialog.getByRole("button", { name: "Save access" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal(state.writes[0].user_id, "stable-reader");
  assert.equal("username" in state.writes[0], false);
  assert.equal(state.writes[0].permissions.can_configure, true);
});

test("lookup rejection retains the draft and sends no automatic retry", async t => {
  const { page, state } = await open(t);
  state.error = 422;
  await page.getByRole("button", { name: "Add person" }).click();
  const dialog = page.getByRole("dialog", { name: "Add person", exact: true });
  await dialog.getByLabel("Sign-in email", { exact: true }).fill("unknown@example.test");
  await dialog.getByRole("checkbox", { name: "I understand this person", exact: false }).check();
  await dialog.getByRole("button", { name: "Save access" }).click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(await dialog.getByLabel("Sign-in email", { exact: true }).inputValue(), "unknown@example.test");
  assert.equal(state.writes.length, 1);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "detached" });
});

test("recipient details clear when access is revoked", async t => {
  const { page, state } = await open(t);
  state.readError = 403;
  await page.reload();
  await page.getByRole("alert").getByText("Access unavailable.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Add person" }).count(), 0);
  assert.equal(await page.getByText("renamed@example.test", { exact: true }).count(), 0);
});

for (const theme of ["dark", "light"]) for (const width of [1440, 768, 320]) {
  test(`sharing dialog is usable at ${width}px in ${theme}`, async t => {
    const { page } = await open(t, width, theme);
    await page.getByRole("button", { name: "Add person" }).click();
    const dialog = page.getByRole("dialog", { name: "Add person", exact: true });
    await dialog.getByLabel("Sign-in email", { exact: true }).fill("existing-individual-account@example.test");
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    assert.ok(await dialog.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth + 1;
    }));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    if (width === 320) assert.ok(await dialog.getByLabel("Sign-in email", { exact: true })
      .evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 16));
    await dialog.getByRole("button", { name: "Cancel" }).press("Escape");
    await dialog.waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement?.textContent.trim() === "Add person");
    assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), "Add person");
  });
}

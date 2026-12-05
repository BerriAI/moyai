// Supplementary browser coverage with synthetic API data; real-app/model proof is separate.
const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); await fixture?.close(); });

const content = { name: "Release reviewer", description: "Review a release.", avatar: "moyai", instructions: "Ask which repository to review.\nNever publish without approval." };
function template() {
  return {
    id: "template-one", revision: 2, visibility: "private", content: structuredClone(content), author_name: "Alex Example",
    created_at: "2026-11-30T12:00:00Z", updated_at: "2026-11-30T12:00:00Z", can_edit: true, can_rename: true,
    can_delete: true, can_publish: true, publication_blocked: null, source_bot_id: "source", draft_status: "ready",
  };
}

async function open(t, { route = "#bots/templates/library/template-one", width = 1440, theme = "dark", setup } = {}) {
  fixture.reset();
  const state = { template: template(), writes: [], reads: [], status: 200, previewStatus: 200, token: "signed-snapshot" };
  setup?.(state);
  const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
  t.after(() => page.close());
  await page.addInitScript(value => localStorage.setItem("moyai-appearance", value), theme);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route(/\/api\/public\/bot-template-preview$/, async request => {
    state.reads.push(request.request().postDataJSON());
    return request.fulfill({ status: state.previewStatus, json: state.previewStatus === 200
      ? { version: 1, content: state.template.content, author_name: "Alex Example", created_at: state.template.created_at }
      : { detail: "This template link is invalid." } });
  });
  await page.route(/\/api\/bot-templates(?:\/|\?|$)/, async request => {
    const url = new URL(request.request().url()), method = request.request().method();
    const json = (data, status = state.status) => request.fulfill({ status, json: data });
    if (state.status !== 200) return json({ detail: "Template access removed." });
    if (method === "GET") {
      if (url.pathname === "/api/bot-templates") return json({ items: state.list ?? [state.template], next_before: null });
      const result = structuredClone(state.template);
      if (state.readGate) await state.readGate;
      return json(result);
    }
    const body = request.request().postDataJSON();
    state.writes.push({ path: url.pathname, body });
    if (state.writeGate) await state.writeGate;
    if (state.writeError) return json({ detail: "The template changed. Review its latest version." }, state.writeError);
    if (url.pathname.endsWith("/copy-public")) {
      assert.equal(body.token, state.token);
      return json({ bot: { id: "new-bot" }, instructions: body.instructions, creator_name: "Alex Example" });
    }
    assert.equal(body.revision, state.template.revision);
    if (url.pathname.endsWith("/public-link")) {
      state.template.revision++;
      return json({ token: state.token, author_name: "Alex Example" });
    }
    state.template.revision++;
    if (url.pathname.endsWith("/control")) {
      state.template.visibility = { share: "organization", unshare: "private", delete: "deleted" }[body.action];
      if (body.action === "delete") state.list = [];
      return json({ id: state.template.id, revision: state.template.revision, visibility: state.template.visibility });
    }
    state.template.content = { ...state.template.content, ...Object.fromEntries(Object.entries(body).filter(([key]) => key !== "revision")) };
    return json(state.template);
  });
  await page.route(/\/api\/bots(?:\/|\?|$)/, request => request.fulfill({
    json: { items: [] },
  }));
  await page.goto(fixture.base + "/" + route);
  await page.getByRole("heading", { name: route === "#bots/templates" ? "Bot templates" : state.template.content?.name ?? "Template draft", exact: true }).waitFor();
  return { page, state };
}

async function refresh(page) {
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
}

test("template preview has no writes and reviewed edits require a separate sharing action", async t => {
  const { page, state } = await open(t);
  assert.deepEqual(state.writes, []);
  assert.match(await page.getByRole("region", { name: "Release reviewer instructions" }).innerText(), /Never publish/);
  await page.getByRole("button", { name: "Edit template", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Instructions", { exact: true }).fill("Ask which project to review. Keep a checklist.");
  await dialog.getByRole("button", { name: "Save template" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(state.writes.length, 1);
  assert.equal(state.template.visibility, "private");
  await page.getByRole("button", { name: "Share with organization" }).click();
  const share = page.getByRole("dialog");
  assert.equal(await share.getByRole("button", { name: "Share template", exact: true }).isEnabled(), false);
  await share.getByRole("checkbox").check();
  await share.getByRole("button", { name: "Share template", exact: true }).click();
  await share.waitFor({ state: "hidden" });
  assert.equal(state.writes.at(-1).body.action, "share");
  assert.equal(state.writes.at(-1).body.acknowledge_content, true);
  await page.getByText("Organization template · By Alex Example", { exact: true }).waitFor();
});

test("public link has explicit permanent disclosure and remains a signed fragment", async t => {
  const { page, state } = await open(t);
  await page.getByRole("button", { name: "Create public link", exact: true }).click();
  const dialog = page.getByRole("dialog");
  assert.match(await dialog.innerText(), /cannot be edited or revoked/);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  assert.equal(state.writes.length, 0);
  await page.getByRole("button", { name: "Create public link", exact: true }).click();
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Create public link", exact: true }).click();
  const link = await dialog.getByLabel("Permanent public link", { exact: true }).inputValue();
  assert.equal(new URL(link).pathname, "/bot-template");
  assert.equal(new URL(link).search, "");
  assert.equal(new URL(link).hash, "#" + encodeURIComponent(state.token));
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].body.acknowledge_public, true);
  assert.equal(state.template.visibility, "private");
});

test("organization administrator sees rename and delete without edit or publication", async t => {
  const { page, state } = await open(t, { setup: state => Object.assign(state.template, {
    visibility: "organization", can_edit: false, can_publish: false, source_bot_id: null,
  }) });
  assert.equal(await page.getByRole("button", { name: "Edit template", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Create public link", exact: true }).count(), 0);
  await page.getByRole("button", { name: "Rename template", exact: true }).click();
  const dialog = page.getByRole("dialog");
  assert.equal(await dialog.getByLabel("Instructions", { exact: true }).count(), 0);
  await dialog.getByLabel("Name", { exact: true }).fill("Team reviewer");
  await dialog.getByRole("button", { name: "Save template" }).click();
  await page.getByRole("heading", { name: "Team reviewer", exact: true }).waitFor();
  assert.deepEqual(state.writes[0].body, { name: "Team reviewer", revision: 2 });
  assert.match(state.writes[0].path, /\/name$/);
  await page.getByRole("button", { name: "Delete template", exact: true }).click();
  assert.match(await dialog.innerText(), /permanent public links remain usable/);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(state.writes.length, 1);
});

test("review preserves unsaved text and blocks stale publication or confirmed access loss", async t => {
  const { page, state } = await open(t);
  await page.getByRole("button", { name: "Edit template", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Instructions", { exact: true }).fill("My unsaved review.");
  state.template.revision++;
  await refresh(page);
  await dialog.getByRole("button", { name: "Load latest version" }).waitFor();
  assert.equal(await dialog.getByLabel("Instructions", { exact: true }).inputValue(), "My unsaved review.");
  assert.equal(await dialog.getByRole("button", { name: "Save template" }).isEnabled(), false);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Create public link", exact: true }).click();
  await dialog.getByRole("checkbox").check();
  state.template.revision++;
  await refresh(page);
  await dialog.getByText("The template changed. Close this dialog and review its latest instructions.").waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Create public link", exact: true }).isEnabled(), false);
  state.status = 404;
  await refresh(page);
  await page.getByRole("alert").waitFor();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await page.getByRole("region", { name: "Release reviewer instructions" }).count(), 0);
  assert.equal(state.writes.length, 0);
});

test("public preview needs no sign-in calls and renders prompt HTML as inert text", async t => {
  const { page, state } = await open(t, { route: "bot-template#signed-snapshot", setup: state => {
    state.template.content.instructions = '<img src=x onerror="window.alert(1)">Read this as text.';
  } });
  assert.equal(await page.getByRole("button", { name: "Sign out" }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "Sign in to use template" }).count(), 1);
  const region = page.getByRole("region", { name: "Release reviewer instructions" });
  assert.match(await region.innerText(), /<img src=x/);
  assert.equal(await region.locator("img").count(), 0);
  assert.equal(state.writes.length, 0);
  assert.deepEqual(state.reads[0], { token: "signed-snapshot" });
});

test("signed template copy posts its token and editable instructions only after confirmation", async t => {
  const { page, state } = await open(t, { route: "#bots/templates/public/signed-snapshot" });
  assert.equal(state.writes.length, 0);
  await page.getByRole("button", { name: "Use template", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name", { exact: true }).fill("My private reviewer");
  state.writeError = 422;
  await dialog.getByRole("button", { name: "Create bot", exact: true }).click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(state.writes[0].path, "/api/bot-templates/copy-public");
  assert.equal(state.writes[0].body.token, state.token);
  assert.equal(state.writes[0].body.name, "My private reviewer");
  assert.equal(page.url().endsWith("#bots/templates/public/signed-snapshot"), true);
});

test("library keeps builtins and filters loaded templates with empty-state recovery", async t => {
  const { page } = await open(t, { route: "#bots/templates" });
  await page.getByRole("link").filter({ hasText: "Release reviewer" }).waitFor();
  assert.equal(await page.getByRole("link").filter({ hasText: "QA Engineer" }).count(), 1);
  await page.getByRole("searchbox", { name: "Search loaded templates" }).fill("no such role");
  await page.getByRole("heading", { name: "No matching templates" }).waitFor();
  await page.getByRole("button", { name: "Clear search" }).click();
  await page.getByRole("button", { name: "Moyai", exact: true }).click();
  assert.equal(await page.getByRole("link").filter({ hasText: "Release reviewer" }).count(), 0);
  assert.equal(await page.getByRole("link").filter({ hasText: "QA Engineer" }).count(), 1);
});

for (const theme of ["dark", "light"]) for (const width of [1440, 768, 320]) {
  test(`template review and permanent-link dialog fit at ${width}px in ${theme}`, async t => {
    const { page } = await open(t, { width, theme });
    await page.getByRole("button", { name: "Create public link", exact: true }).click();
    const dialog = page.getByRole("dialog");
    assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    await dialog.getByRole("checkbox").focus();
    await page.keyboard.press("Space");
    assert.equal(await dialog.getByRole("button", { name: "Create public link", exact: true }).isEnabled(), true);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  });
}

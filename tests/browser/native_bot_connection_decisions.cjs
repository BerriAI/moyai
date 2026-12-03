// Real React and generated SDK against synthetic APIs; supplementary to actual-app/provider proof.
const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await fixture?.close(); });

const decisionPath = "/api/bot-connection-decisions/7";
const acknowledgement = "I understand that people using this bot can ask it to use this connection with the permissions above.";
const removalAcknowledgement = "I understand that this removes the connection for everyone using this bot.";

async function open(t, {
  route = "bots/connection-decisions?request=7", width = 1440, theme = "dark",
  action = "grant", readStatus = 200, choice = {}, slackRequired = false,
} = {}) {
  fixture.reset();
  const grant = {
    id: "grant-one", bot_id: "former-bot", bot_name: "Release helper", connection_id: "account-one",
    name: "Release repository", kind: "github", giver_id: "viewer", giver_name: "Alex Example",
    read_only: true, require_approval: true, slack_allowed: false, allowed_tools: ["get_pull_request"],
    revision: 4, status: "available", can_revoke: true,
    created_at: "2026-12-01T12:00:00Z", updated_at: "2026-12-01T12:00:00Z",
  };
  const account = {
    id: "account-one", revision: 2, name: "Research gateway", kind: "mcp",
    account: "alex@example.test", endpoint: "https://research.example.test/mcp",
    read_only: false, require_approval: false, allowed_tools: ["lookup", "create_note"], ...choice,
  };
  const state = {
    item: {
      id: 7, bot_id: "former-bot", bot_name: "Release helper", bot_revision: 3, revision: 1,
      request: action === "remove"
        ? { action, grant_id: grant.id, grant_revision: grant.revision, reason: "Remove the account you previously gave." }
        : { action, kind: account.kind, connection_id: null, reason: "Use your account for the requested research." },
      state: "pending", status: "Waiting for the original requester to review account access.",
      expires_at: "2026-12-09T08:00:00Z", slack_required: slackRequired, can_decide: true,
      choices: action === "grant" ? [account, { ...account, id: "account-two", revision: 8,
        account: "release@example.test", endpoint: "https://release.example.test/mcp", allowed_tools: ["lookup"] }] : [],
      choices_truncated: false, target: action === "remove" ? grant : null,
    },
    grants: [grant], reads: [], writes: [], readStatus, givenStatus: 200, writeStatus: 200,
  };
  const page = await browser.newPage({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.addInitScript(value => localStorage.setItem("moyai-appearance", value), theme);
  await page.route(/\/api\/(?:bot-connection-decisions|bot-connections\/given|bots\/)/, async route => {
    const req = route.request(), url = new URL(req.url()), pathname = url.pathname;
    const json = (data, status = 200) => route.fulfill({ json: data, status });
    if (req.method() === "GET") {
      state.reads.push(pathname);
      if (pathname === "/api/bot-connections/given") return state.givenStatus === 200
        ? json(state.grants) : json({ detail: "Your account access changed." }, state.givenStatus);
      if (pathname.startsWith("/api/bots/")) return json({ detail: "You no longer belong to this bot." }, 404);
      if (state.readStatus !== 200) return json({ detail: "Account request not found." }, state.readStatus);
      if (pathname === "/api/bot-connection-decisions") return json({ items: [state.item], next_cursor: null });
      return pathname === decisionPath ? json(state.item) : json({ detail: "Account request not found." }, 404);
    }
    state.writes.push({ path: pathname, method: req.method(), body: req.postDataJSON() });
    if (state.writeStatus !== 200) return json({ detail: "This access changed. Review its current state." }, state.writeStatus);
    if (pathname === `${decisionPath}/decide`) {
      state.item = { ...state.item, revision: state.item.revision + 1, can_decide: false, choices: [],
        state: "ready", status: "Your decision was saved; waiting for existing work to settle." };
      return json(state.item);
    }
    if (pathname === "/api/bots/former-bot/connections/grant-one/revoke") {
      state.grants = [];
      return json({ id: "grant-one", revision: 5 });
    }
    return json({ detail: "Unexpected fixture mutation." }, 404);
  });
  await page.goto(`${fixture.base}/#${route}`);
  await page.getByRole("heading", {
    name: route.startsWith("bots/personal-access") ? "Personal bot access" : "Bot account request", exact: true,
  }).waitFor();
  return { page, state };
}

async function review(page, account = "alex@example.test") {
  await page.getByRole("button", { name: "Review account access", exact: true }).click();
  const dialog = page.getByRole("dialog");
  if (account) await choose(page, dialog, account);
  return dialog;
}

async function choose(page, dialog, account) {
  await dialog.getByRole("combobox", { name: "Your connected account" }).click();
  await page.getByRole("option", { name: `Research gateway · ${account}`, exact: true }).click();
}

const acknowledge = dialog => dialog.getByRole("checkbox", { name: acknowledgement, exact: true });
const give = dialog => dialog.getByRole("button", { name: "Give access", exact: true });
const visibilityRefresh = page => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

test("original requester chooses an exact account, scopes and revisions through the generated SDK", async t => {
  const { page, state } = await open(t);
  const dialog = await review(page, "release@example.test");
  assert.deepEqual(state.reads, [decisionPath]);
  assert.deepEqual(state.writes, []);
  await dialog.getByText("Server:").waitFor();
  await dialog.getByText("https://release.example.test/mcp", { exact: true }).waitFor();
  await dialog.getByText("Permitted tools: lookup", { exact: true }).waitFor();
  assert.equal(await give(dialog).isEnabled(), false);
  await acknowledge(dialog).check();
  await give(dialog).click();
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("status").filter({ hasText: "Your decision was saved" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Review account access" }).count(), 0);
  assert.deepEqual(state.writes, [{
    path: `${decisionPath}/decide`, method: "POST", body: { decision: {
      action: "grant", revision: 1, bot_revision: 3, connection_id: "account-two", connection_revision: 8,
      allowed_tools: ["lookup"], read_only: true, require_approval: true, slack_allowed: false, acknowledge_access: true,
    } },
  }]);
});

test("every scope change and switching accounts requires fresh acknowledgement", async t => {
  const { page, state } = await open(t);
  const dialog = await review(page);
  for (const name of ["Read only", "Require approval for writes", "Allow use in Slack"]) {
    await acknowledge(dialog).check();
    assert.equal(await give(dialog).isEnabled(), true);
    await dialog.getByRole("checkbox", { name, exact: false }).click();
    assert.equal(await acknowledge(dialog).isChecked(), false);
    assert.equal(await give(dialog).isEnabled(), false);
  }
  await acknowledge(dialog).check();
  await choose(page, dialog, "release@example.test");
  assert.equal(await acknowledge(dialog).isChecked(), false);
  assert.equal(await dialog.getByRole("checkbox", { name: "Read only", exact: false }).isChecked(), true);
  assert.equal(await dialog.getByRole("checkbox", { name: "Require approval for writes", exact: false }).isChecked(), true);
  assert.equal(await dialog.getByRole("checkbox", { name: "Allow use in Slack", exact: false }).isChecked(), false);
  assert.equal(await give(dialog).isEnabled(), false);
  assert.deepEqual(state.writes, []);
});

test("existing read-only and approval restrictions cannot be relaxed", async t => {
  const { page } = await open(t, { choice: { read_only: true, require_approval: true } });
  const dialog = await review(page);
  for (const name of ["Read only", "Require approval for writes"]) {
    const control = dialog.getByRole("checkbox", { name, exact: false });
    assert.equal(await control.isChecked(), true);
    assert.equal(await control.isEnabled(), false);
  }
});

test("a Slack-origin request requires Slack consent followed by a fresh acknowledgement", async t => {
  const { page, state } = await open(t, { slackRequired: true });
  const dialog = await review(page);
  await dialog.getByText("This request came from Slack.", { exact: false }).waitFor();
  await acknowledge(dialog).check();
  assert.equal(await give(dialog).isEnabled(), false);
  await dialog.getByRole("checkbox", { name: "Allow use in Slack", exact: false }).check();
  assert.equal(await acknowledge(dialog).isChecked(), false);
  assert.equal(await give(dialog).isEnabled(), false);
  await acknowledge(dialog).check();
  await give(dialog).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].body.decision.slack_allowed, true);
});

test("a Slack account is read-only and does not offer a second sender identity", async t => {
  const { page } = await open(t, { choice: { kind: "slack", endpoint: null } });
  const dialog = await review(page);
  const readOnly = dialog.getByRole("checkbox", { name: "Read only", exact: false });
  assert.equal(await readOnly.isChecked(), true);
  assert.equal(await readOnly.isEnabled(), false);
  assert.equal(await dialog.getByRole("checkbox", { name: "Require approval for writes", exact: false }).count(), 0);
  await dialog.getByText("Slack account grants provide reads.", { exact: false }).waitFor();
});

for (const changed of ["request", "bot", "account"]) {
  test(`a stale ${changed} revision refreshes without retrying or adopting the new consent`, async t => {
    const { page, state } = await open(t);
    let dialog = await review(page);
    await acknowledge(dialog).check();
    state.writeStatus = 409;
    if (changed === "request") state.item.revision++;
    if (changed === "bot") state.item.bot_revision++;
    if (changed === "account") state.item.choices[0].revision++;
    await give(dialog).click();
    await dialog.getByRole("alert").filter({ hasText: "This request or account changed." }).waitFor();
    assert.equal(await give(dialog).isEnabled(), false);
    assert.equal(await dialog.getByRole("button", { name: "Decline request" }).isEnabled(), false);
    assert.equal(state.writes.length, 1);
    assert.deepEqual([state.writes[0].body.decision.revision, state.writes[0].body.decision.bot_revision,
      state.writes[0].body.decision.connection_revision], [1, 3, 2]);
    const refreshed = page.waitForResponse(response => response.url().endsWith(decisionPath));
    await visibilityRefresh(page);
    await refreshed;
    assert.equal(state.writes.length, 1);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    dialog = await review(page);
    assert.equal(await acknowledge(dialog).isChecked(), false);
    assert.equal(await give(dialog).isEnabled(), false);
    state.writeStatus = 200;
    await acknowledge(dialog).check();
    await give(dialog).click();
    await dialog.waitFor({ state: "detached" });
    assert.equal(state.writes.length, 2);
    const accepted = state.writes[1].body.decision;
    assert.deepEqual([accepted.revision, accepted.bot_revision, accepted.connection_revision],
      [changed === "request" ? 2 : 1, changed === "bot" ? 4 : 3, changed === "account" ? 3 : 2]);
  });
}

for (const deniedBy of ["poll", "write"]) {
  test(`${deniedBy} permission loss clears the open decision and protected account data`, async t => {
    const { page, state } = await open(t);
    const dialog = await review(page);
    if (deniedBy === "poll") {
      state.readStatus = 403;
      await visibilityRefresh(page);
    } else {
      state.writeStatus = 403;
      await acknowledge(dialog).check();
      await give(dialog).click();
    }
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("alert").waitFor();
    assert.equal(await page.getByText("Release helper", { exact: false }).count(), 0);
    assert.equal(await page.getByText("alex@example.test", { exact: false }).count(), 0);
    assert.equal(await page.getByText("https://research.example.test/mcp", { exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Review account access" }).count(), 0);
    assert.equal(state.writes.length, deniedBy === "write" ? 1 : 0);
  });
}

test("a different requester receives no decision or account metadata from the deep link", async t => {
  const { page, state } = await open(t, { readStatus: 404 });
  await page.getByRole("alert").filter({ hasText: "Account request not found." }).waitFor();
  assert.equal(await page.getByText("Release helper", { exact: false }).count(), 0);
  assert.deepEqual(state.reads, [decisionPath]);
  assert.deepEqual(state.writes, []);
});

test("switching a deep link clears the previous open decision before loading the new request", async t => {
  const { page, state } = await open(t);
  await review(page);
  await page.evaluate(() => { location.hash = "bots/connection-decisions?request=8"; });
  await page.getByRole("dialog").waitFor({ state: "detached" });
  await page.getByRole("alert").filter({ hasText: "Account request not found." }).waitFor();
  assert.equal(await page.getByText("alex@example.test", { exact: false }).count(), 0);
  assert.deepEqual(state.reads, [decisionPath, "/api/bot-connection-decisions/8"]);
  assert.deepEqual(state.writes, []);
});

test("requested removal binds the exact grant and its revision after explicit acknowledgement", async t => {
  const { page, state } = await open(t, { action: "remove" });
  const dialog = await review(page, null), remove = dialog.getByRole("button", { name: "Remove access", exact: true });
  await dialog.getByText("Release repository · Given by Alex Example", { exact: true }).waitFor();
  assert.equal(await remove.isEnabled(), false);
  await dialog.getByRole("checkbox", { name: removalAcknowledgement, exact: true }).check();
  await remove.click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(state.writes, [{
    path: `${decisionPath}/decide`, method: "POST", body: { decision: {
      action: "remove", revision: 1, bot_revision: 3, grant_id: "grant-one", grant_revision: 4, acknowledge_removal: true,
    } },
  }]);
});

test("a giver removes an exact grant from personal access after losing bot membership", async t => {
  const { page, state } = await open(t, { route: "bots/personal-access" });
  const section = page.getByRole("region", { name: "Account access you gave" });
  await section.getByText("Bot: Release helper", { exact: true }).waitFor();
  await section.getByRole("button", { name: "Remove", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Remove connection access?" });
  await dialog.getByText("Existing results remain in its history", { exact: false }).waitFor();
  await dialog.getByRole("button", { name: "Remove access", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  await section.getByText("You have not given any bots account access.").waitFor();
  assert.equal(state.reads.some(path => path.startsWith("/api/bots/")), false);
  assert.deepEqual(state.writes, [{
    path: "/api/bots/former-bot/connections/grant-one/revoke", method: "POST", body: { revision: 4 },
  }]);
});

test("a stale given grant refreshes and blocks removal without retrying", async t => {
  const { page, state } = await open(t, { route: "bots/personal-access" });
  await page.getByRole("region", { name: "Account access you gave" }).getByRole("button", { name: "Remove", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Remove connection access?" });
  state.grants[0].revision++; state.writeStatus = 409;
  await dialog.getByRole("button", { name: "Remove access", exact: true }).click();
  await dialog.getByRole("alert").filter({ hasText: "This grant changed." }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Remove access", exact: true }).isEnabled(), false);
  assert.equal(state.writes.length, 1);
  assert.deepEqual(state.writes[0].body, { revision: 4 });
});

test("permission loss clears the given-grant removal modal and protected rows", async t => {
  const { page, state } = await open(t, { route: "bots/personal-access" });
  const section = page.getByRole("region", { name: "Account access you gave" });
  await section.getByRole("button", { name: "Remove", exact: true }).click();
  state.givenStatus = 403;
  await visibilityRefresh(page);
  await page.getByRole("dialog", { name: "Remove connection access?" }).waitFor({ state: "detached" });
  await section.getByRole("alert").filter({ hasText: "Your account access changed." }).waitFor();
  assert.equal(await section.getByText("Release repository", { exact: true }).count(), 0);
  assert.deepEqual(state.writes, []);
});

for (const query of ["", "?request=", "?request=0", "?request=-1", "?request=7extra", "?request=9007199254740992"]) {
  test(`invalid account link ${query || "(missing request)"} never loads a catalog or writes`, async t => {
    const { page, state } = await open(t, { route: `bots/connection-decisions${query}` });
    await page.getByRole("alert").filter({ hasText: "This account request link is invalid." }).waitFor();
    assert.deepEqual(state.reads, []);
    assert.deepEqual(state.writes, []);
  });
}

for (const width of [1440, 768, 320]) for (const theme of ["dark", "light"]) {
  test(`account consent and given-grant removal at ${width}px ${theme}: keyboard and overflow`, async t => {
    const { page } = await open(t, { width, theme });
    await page.getByRole("heading", { name: "Bot account request", exact: true }).and(page.locator(":focus")).waitFor();
    const dialog = await review(page);
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]')), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Review account access" }).and(page.locator(":focus")).waitFor();
    await page.getByRole("link", { name: "All personal access", exact: true }).click();
    const section = page.getByRole("region", { name: "Account access you gave" });
    await section.getByRole("button", { name: "Remove", exact: true }).click();
    const removing = page.getByRole("dialog", { name: "Remove connection access?" });
    await removing.waitFor();
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]')), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await removing.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true);
    await page.keyboard.press("Escape");
    await removing.waitFor({ state: "detached" });
  });
}

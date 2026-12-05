const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { chromium } = require("playwright");
const { settingsFixture } = require("../fixtures/settings.cjs");
let fixture, browser;
before(async () => { fixture = await settingsFixture(); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await fixture?.close(); });

for (const width of [320, 768, 1440]) {
  test(`Microsoft sign-in from the product login screen at ${width}px`, async t => {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    t.after(() => page.close());
    const starts = [];
    await page.route("**/api/me", route => route.fulfill({ status: 401, json: { detail: "Sign in." } }));
    await page.route("**/api/auth/config", route => route.fulfill({ json: {
      mode: "existing", entra_enabled: true, google_enabled: false, okta_enabled: false,
      access_enabled: false, password_enabled: false,
    } }));
    await page.route("**/api/auth/entra/start", route => {
      starts.push(route.request().postDataJSON());
      return route.fulfill({ json: { url: fixture.base + "/test-authorization" } });
    });
    await page.route("**/test-authorization", route => route.fulfill({ body: "Test Microsoft authorization" }));
    await page.goto(fixture.base + "/?signin=cancelled", { waitUntil: "domcontentloaded" });
    await page.getByRole("status").filter({ hasText: "Sign-in was cancelled." }).waitFor({ timeout: 5000 });
    const microsoft = page.getByRole("button", { name: "Sign in with Microsoft" });
    await microsoft.click();
    await page.waitForURL("**/test-authorization");
    assert.equal(starts.length, 1);
  });
}

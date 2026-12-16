import assert from "node:assert/strict"
import { test } from "node:test"
import { chromium } from "playwright-core"

test("Slack credentials can be reviewed without exposing saved secrets", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN })
  t.after(() => browser.close())
  for (const mode of ["deployment pending", "deployment connected", "saved", "new"]) {
    await t.test(mode, async t => {
      const page = await browser.newPage()
      t.after(() => page.close())
      const fresh = mode === "new"
      const managed = mode.startsWith("deployment")
      const status = {
        revision: fresh || mode === "deployment pending" ? null : "saved-revision",
        state: fresh ? "disconnected" : mode === "deployment pending" ? "pending" : "running",
        clientId: fresh ? undefined : "123456.789012",
        clientSecretSet: !fresh,
        signingSecretSet: !fresh,
        deploymentCredentials: managed,
        eventsUrl: "http://localhost/hooks/slack/events",
        redirectUrl: "http://localhost/api/admin/integrations/slack/oauth/callback",
      }
      let submitted
      await page.route("**/api/**", route => {
        const request = route.request()
        const endpoint = new URL(request.url()).pathname
        if (endpoint === "/api/admin/integrations/slack" && request.method() === "PUT") {
          submitted = request.postDataJSON()
        }
        const responses = {
          "/api/auth/config": { mode: "litellm" },
          "/api/me": { user: { name: "Workspace admin", role: "admin" } },
          "/api/sessions": { sessions: [] },
          "/api/harnesses": { harnesses: [] },
          "/api/models": { models: [] },
          "/api/admin/integrations/slack": status,
        }
        return route.fulfill({ json: responses[endpoint] ?? {} })
      })
      await page.goto(process.env.MOYAI_WEB_URL ?? "http://127.0.0.1:5173")
      await page.getByRole("button", { name: "Admin", exact: true }).click()
      await page.getByRole("button", { name: fresh ? "Connect Slack" : "Manage", exact: true }).click()
      const dialog = page.getByRole("dialog")
      const id = dialog.getByLabel("Client ID")
      assert.equal(await id.inputValue(), status.clientId ?? "")
      assert.equal(await id.evaluate(input => input.readOnly), managed)
      assert.equal(await dialog.getByText("This deployment provides these Slack app credentials.").count(), Number(managed))
      for (const label of ["Client Secret", "Signing Secret"]) {
        const secret = dialog.getByLabel(label)
        assert.equal(await secret.inputValue(), "")
        assert.equal(await secret.getAttribute("placeholder"), fresh ? null : "Saved, leave blank to keep")
        assert.equal(await secret.evaluate(input => input.required), fresh)
      }
      if (mode === "saved" || mode === "deployment pending") {
        await dialog.getByLabel("Signing Secret").fill("replacement")
        await dialog.getByRole("button", { name: "Save credentials", exact: true }).click()
        await dialog.waitFor({ state: "hidden" })
        assert.deepEqual(submitted, { revision: status.revision, clientId: status.clientId, clientSecret: "", signingSecret: "replacement" })
      }
    })
  }
})

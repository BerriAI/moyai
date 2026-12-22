import assert from "node:assert/strict"
import { test } from "node:test"
import { desktopKeyPair, openSignIn, sealSignIn } from "./desktop-sign-in.js"

const cookies = [{ name: "moyai_session", value: "secret-value" }]
const state = "s".repeat(32)

test("only the app that started sign-in can read the session", () => {
  const app = desktopKeyPair()
  const sealed = sealSignIn(cookies, app.publicKey, state)
  assert.ok(!sealed.includes("secret-value"))
  assert.deepEqual(openSignIn(sealed, app, state), cookies)
  assert.throws(() => openSignIn(sealed, desktopKeyPair(), state))
  assert.throws(() => openSignIn(sealed, app, "t".repeat(32)), "a response from another attempt")
  assert.throws(() => openSignIn(sealed.slice(0, -4) + "AAAA", app, state), "a changed response")
})

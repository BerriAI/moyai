import assert from "node:assert/strict"
import test from "node:test"
import { canSignInHere, connectorStartPath } from "../src/components/useConnectorSignIn"

test("only a server waiting on this person's OAuth sign-in opens the in-place window", () => {
  assert.equal(canSignInHere({ authStatus: "needs_auth" }), true)
  assert.equal(canSignInHere({ authStatus: "expired" }), true)
  assert.equal(canSignInHere({ authStatus: "connected" }), false)
  // No per-user status from the gateway: keep the gateway link.
  assert.equal(canSignInHere({}), false)
  // An admin has to add the OAuth client first, and a key is typed in, not signed in to.
  assert.equal(canSignInHere({ authStatus: "needs_auth", needsOAuthClient: "gmail" }), false)
  assert.equal(canSignInHere({ authStatus: "needs_auth", byok: true }), false)
})

test("the start path escapes the server id", () => {
  assert.equal(connectorStartPath("a/b c"), "/api/integrations/connectors/a%2Fb%20c/oauth/start")
})

import assert from "node:assert/strict"
import { test } from "node:test"
import { DEFAULT_SSO_SCOPES, entraConnection, entraFields, savedProvider } from "../src/ssoProviders.js"

const tenantId = "11111111-2222-3333-4444-555555555555"
const apiScope = "api://66666666-7777-8888-9999-000000000000/access_as_user"

test("Entra fields survive a save and reload", () => {
  for (const scope of ["", apiScope]) {
    const connection = entraConnection(tenantId, scope)
    assert.equal(connection.issuer, `https://login.microsoftonline.com/${tenantId}/v2.0`)
    assert.deepEqual(entraFields(connection), { tenantId, apiScope: scope })
    assert.equal(savedProvider({ ...connection, hasClientSecret: true }), "entra")
  }
})

test("Entra connections the guided form cannot represent keep the raw fields", () => {
  const connection = { ...entraConnection(tenantId, ""), hasClientSecret: true }
  for (const change of [
    { hasClientSecret: false },
    { teamClaim: "roles" },
    { audience: "api://litellm" },
    { scopes: "openid email" },
    { scopes: `${DEFAULT_SSO_SCOPES} ${apiScope} User.Read` },
    { issuer: "https://login.microsoftonline.com/common/v2.0" },
  ]) assert.equal(savedProvider({ ...connection, ...change }), "other", JSON.stringify(change))
})

test("Okta is recognised by its own domains only", () => {
  const connection = { ...entraConnection(tenantId, ""), issuer: "", hasClientSecret: true }
  assert.equal(savedProvider({ ...connection, issuer: "https://example.okta.com/oauth2/default" }), "okta")
  assert.equal(savedProvider({ ...connection, issuer: "https://okta.com.example.test" }), "other")
  assert.equal(savedProvider({ ...connection, issuer: "https://login.example.com" }), "other")
  assert.equal(savedProvider(connection), "other")
})

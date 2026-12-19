import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { describe, it } from "node:test"
import { loadConfig } from "./config.js"
import { MemoryStore } from "./db/store.js"
import { GitHubAccess } from "./github.js"
import { PullRequestReviewLoop } from "./runtime/pr-review-loop.js"
import { SecretBox } from "./workspace/messages.js"

async function fixture() {
  const config = {
    ...loadConfig({ MOYAI_AUTH_MODE: "accounts", MOYAI_SESSION_SECRET: randomBytes(32).toString("hex") }),
    githubUserAppClientId: "fixture-client",
    githubUserAppClientSecret: randomBytes(32).toString("hex"),
  }
  const store = new MemoryStore()
  const box = new SecretBox(config.sessionSecret, "moyai-github-v1")
  // Before the login index, OAuth only wrote the encrypted user link.
  const legacyLink = async (id: string, login: string, clientId = config.githubUserAppClientId) => {
    const key = `workspace:github:link:${id}`
    await store.updateGatewayGrant(key, async () => box.seal(key, { login, clientId, token: "fixture-only" }))
    return store.createUser({
      id, email: `${id}@example.test`, name: id, role: "member", teamId: null, passwordHash: null,
      disabled: false, sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
    })
  }
  const createAccess = () => new GitHubAccess(config, async input => {
    const path = new URL(String(input)).pathname
    if (path === "/login/oauth/access_token") return Response.json({ access_token: "fixture-only" })
    if (path === "/user") return Response.json({ login: "Replacement" })
    assert.fail("Unexpected GitHub request")
  }, Date.now, store)
  const user = await legacyLink("member", "Existing")
  return { store, createAccess, user, legacyLink }
}

describe("GitHub login index upgrade", () => {
  it("backfills once across concurrent webhook deliveries and restarts, without bypassing account checks", async t => {
    const { store, createAccess, user, legacyLink } = await fixture()
    await legacyLink("previous", "WrongClient", "old-client")
    const scans = t.mock.method(store, "listGatewayGrants")
    const github = createAccess()
    const loop = new PullRequestReviewLoop(store, github, { startTurn: async () => assert.fail() }, {
      notify: async () => new Set(["watching-session"]),
    })
    const comment = (delivery: string) => loop.handleWebhook("issue_comment", {
      action: "created", repository: { full_name: "Example/project" }, issue: { number: 1, pull_request: {} },
      comment: { body: "Please review.", user: { login: "EXISTING" }, author_association: "MEMBER" },
    }, delivery)
    const [result, known] = await Promise.all([comment("first"), createAccess().isRegisteredGitHubLogin("existing")])
    assert.equal(result.handled, true)
    assert.equal(known, true)
    assert.equal(await createAccess().isRegisteredGitHubLogin("Existing"), true)
    assert.equal(await github.isRegisteredGitHubLogin("unknown"), false)
    assert.equal(await github.isRegisteredGitHubLogin("wrongclient"), false)
    await store.updateUser(user.id, { disabled: true })
    assert.equal((await comment("disabled")).handled, false)
    assert.equal(scans.mock.callCount(), 1)
  })

  it("retains other users sharing a login and drops replaced and disconnected links", async () => {
    const { store, createAccess, user, legacyLink } = await fixture()
    const other = await legacyLink("second", "existing")
    const github = createAccess()
    const origin = "https://example.test"
    const url = new URL(await github.connections.authorizeUrl(user, origin))
    await github.completeOAuth("fixture-code", url.searchParams.get("state")!, user, origin)
    assert.equal(await github.isRegisteredGitHubLogin("replacement"), true)
    assert.equal(await github.isRegisteredGitHubLogin("existing"), true)
    await github.connections.disconnect(other.id)
    assert.equal(await github.isRegisteredGitHubLogin("existing"), false)
    assert.equal(await store.getGatewayGrant("workspace:github:login:existing"), null)
    await github.connections.disconnect(user.id)
    assert.equal(await github.isRegisteredGitHubLogin("replacement"), false)
  })

  it("retries an interrupted migration on the next delivery", async t => {
    const { store, createAccess } = await fixture()
    const github = createAccess()
    t.mock.method(store, "listGatewayGrants", async () => { throw new Error("store unavailable") }, { times: 1 })
    await assert.rejects(github.isRegisteredGitHubLogin("existing"), /store unavailable/)
    assert.equal(await github.isRegisteredGitHubLogin("existing"), true)
  })
})

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { teamAliasFor, teamLabel, userSearchText } from "../src/teamDisplay"

describe("team display", () => {
  it("shows the alias when set and falls back to the raw team id", () => {
    assert.equal(teamLabel("team-alpha", { "team-alpha": "Platform Engineering" }), "Platform Engineering")
    assert.equal(teamLabel("team-alpha", {}), "team-alpha")
    assert.equal(teamLabel("team-alpha"), "team-alpha")
    assert.equal(teamLabel(null, { "team-alpha": "Platform Engineering" }), null)
  })

  it("matches admin user search on name, email, team id, and alias", () => {
    const grace = { name: "Grace", email: "grace@example.test", teamId: "team-alpha" }
    const aliases = { "team-alpha": "Platform Engineering" }
    assert.ok(userSearchText(grace, aliases).includes("platform engineering"))
    assert.ok(userSearchText(grace, aliases).includes("team-alpha"))
    assert.ok(userSearchText(grace, aliases).includes("grace@example.test"))
    assert.ok(!userSearchText({ ...grace, teamId: null }, aliases).includes("platform"))
    assert.ok(userSearchText(grace).includes("team-alpha"))
  })

  it("only reads aliases from the map's own keys", () => {
    const user = { name: "Grace", email: "grace@example.test", teamId: "constructor" }
    assert.equal(teamAliasFor(user.teamId, {}), undefined)
    assert.equal(teamLabel(user.teamId), "constructor")
    assert.ok(!userSearchText(user).includes("[native code]"))
    const aliases = Object.fromEntries([["__proto__", "Platform"]])
    assert.equal(teamAliasFor("__proto__", aliases), "Platform")
    assert.equal(teamLabel("__proto__", aliases), "Platform")
  })
})

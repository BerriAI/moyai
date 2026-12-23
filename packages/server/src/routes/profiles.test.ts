import assert from "node:assert/strict"
import { test } from "node:test"
import { signSessionToken } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"

test("profile routes authenticate, validate, and isolate profile CRUD by user", async t => {
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "local", MOYAI_TEMPORAL_ENABLED: "false" })
  const { app, close } = await createServer({ config, sandboxes: new WarmEndpointPoolProvider([]) })
  t.after(close)
  const request = (method: "GET" | "POST" | "PUT" | "DELETE", name = "", user?: string, payload?: object) => app.inject({
    method, url: `/api/profiles${name ? `/${name}` : ""}`, payload,
    headers: user ? { authorization: `Bearer ${signSessionToken({
      id: user, email: `${user}@example.test`, name: user, role: "member", teamId: null,
    }, config.sessionSecret)}` } : {},
  })
  const profile = { harnessId: "codex", modelId: "provider/one" }
  assert.equal((await request("GET")).statusCode, 401)
  assert.equal((await request("PUT", "fast", undefined, profile)).statusCode, 401)
  assert.equal((await request("POST", "fast", undefined, profile)).statusCode, 401)
  assert.equal((await request("DELETE", "fast")).statusCode, 401)
  assert.deepEqual((await request("GET", "", "alice")).json(), { profiles: {} })
  for (const [name, body] of [
    ["Invalid", profile],
    ["fast", { ...profile, harnessId: "missing-agent" }],
    ["fast", { ...profile, modelId: "bad model" }],
    ["fast", { harnessId: profile.harnessId }],
  ] as const) assert.equal((await request("PUT", name, "alice", body)).statusCode, 400)
  assert.deepEqual((await request("PUT", "fast", "alice", { ...profile, harnessId: "missing-harness" })).json(),
    { error: "Choose a known harness." })
  assert.deepEqual((await request("PUT", "fast", "alice", { harnessId: profile.harnessId })).json(),
    { error: "Provide a valid harness and model." })
  assert.equal((await request("DELETE", "Invalid", "alice")).statusCode, 400)
  assert.deepEqual((await request("PUT", "fast", "alice", profile)).json(), { profiles: { fast: profile } })
  assert.deepEqual((await request("GET", "", "bob")).json(), { profiles: {} })
  assert.equal((await request("DELETE", "fast", "bob")).statusCode, 404)
  for (let i = 1; i <= 11; i++) assert.equal((await request("PUT", `p${i}`, "alice", profile)).statusCode, 200)
  const listed = (await request("GET", "", "alice")).json().profiles
  assert.equal(Object.keys(listed).length, 12)
  assert.deepEqual(listed.p11, profile)
  const updated = { ...profile, modelId: "provider/two" }
  assert.deepEqual((await request("PUT", "fast", "alice", updated)).json().profiles.fast, updated)
  const taken = await request("POST", "fast", "alice", profile)
  assert.equal(taken.statusCode, 409)
  assert.match(taken.json().error, /name is taken/)
  assert.deepEqual((await request("GET", "", "alice")).json().profiles.fast, updated)
  const created = await Promise.all([1, 2].map(() => request("POST", "new", "alice", profile)))
  assert.deepEqual(created.map(response => response.statusCode).sort(), [200, 409])
  assert.equal((await request("DELETE", "fast", "alice")).statusCode, 200)
  assert.equal((await request("GET", "", "alice")).json().profiles.fast, undefined)
})

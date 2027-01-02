import assert from "node:assert/strict"
import test from "node:test"
import { readMcpRequest } from "../src/mcpRequest"

function memory() {
  const values = new Map<string, string>()
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
}

test("an MCP sign-in survives the identity provider redirect until it expires", () => {
  const storage = memory()
  const request = { response_type: "code", client_id: "c", redirect_uri: "https://gateway.test/callback", state: "s", code_challenge: "a".repeat(43), code_challenge_method: "S256" }
  const home = { pathname: "/", search: "" }
  const pending = readMcpRequest({ pathname: "/connect/mcp", search: `?${new URLSearchParams({ ...request, nonce: "ignored" })}` }, storage, 0)
  assert.deepEqual(pending, { request, expires: 600_000 })
  assert.deepEqual(readMcpRequest(home, storage, 60_000), pending)
  assert.equal(readMcpRequest(home, storage, 600_001), null)
  assert.equal(readMcpRequest(home, storage, 0), null)
})

test("an incomplete MCP sign-in link says so instead of opening Moyai", () => {
  const pending = readMcpRequest({ pathname: "/connect/mcp", search: "?client_id=c" }, memory(), 0)
  assert.equal(pending?.request, null)
})

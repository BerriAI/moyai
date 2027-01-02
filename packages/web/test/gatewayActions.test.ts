import assert from "node:assert/strict"
import test from "node:test"
import { gatewayAction } from "../src/components/gatewayActions"

test("a rejected action shows the server's reason, or the generic text without one", async t => {
  const fallback = "Check the fields and file format, then try again."
  const exists = "A connector named “pylon” already exists on the gateway. If it isn’t in your list, ask a gateway admin for access to “pylon”."
  const reason = "Registration requires an API key associated with a team. Use a team-scoped key."
  const cases: [Response, string][] = [
    [Response.json({ detail: exists }, { status: 400 }), exists],
    [Response.json({ detail: reason }, { status: 400 }), reason],
    [Response.json({ error: "Gateway rejected the action." }, { status: 400 }), fallback],
    [Response.json({ detail: { error: reason } }, { status: 400 }), fallback],
    [Response.json(null, { status: 400 }), fallback],
    [new Response("<html>", { status: 400 }), fallback],
    [Response.json({ detail: reason }, { status: 403 }), "Your gateway account cannot perform this action."],
  ]
  for (const [response, message] of cases) {
    t.mock.method(globalThis, "fetch", async () => response)
    await assert.rejects(gatewayAction({ group: "discover" }), { message })
  }
})

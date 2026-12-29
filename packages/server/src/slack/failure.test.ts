import assert from "node:assert/strict"
import { test } from "node:test"
import { failureNotice } from "./failure.js"

const notice = (error: string | null, bot = false) => failureNotice({ error, modelId: "anthropic/claude-fable-5-2" }, bot)
const provider = JSON.stringify({ type: "error", error: { type: "invalid_request_error",
  message: "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits." } })

test("an account without credits is named, with the way forward", () => {
  const error = `Internal error: API Error: 400 litellm.BadRequestError: AnthropicException - ${provider}\n\nLiteLLM: model group failed.`
  assert.equal(notice(error), "The task failed: the provider account behind model `anthropic/claude-fable-5-2` is out of credits. "
    + "An admin needs to add credits. The session owner can switch with `!model`, then resend the request.")
  assert.match(notice(error, true)!, /Ask the bot owner to choose another model\.$/)
})

test("other failures show the innermost message without its wrappers", () => {
  const inner = JSON.stringify({ error: { message: "prompt is too long: 210000 tokens over 200000 maximum" } })
  const nested = JSON.stringify({ error: { message: `litellm.BadRequestError: AnthropicException - ${inner}` } })
  assert.equal(notice(`API Error: 400 ${nested}`), "The task failed: prompt is too long: 210000 tokens over 200000 maximum")
  // The runner cuts long errors, which can leave the JSON unfinished.
  assert.equal(notice(`API Error: 529 {"error":{"message":"Overloaded, please wa`), "The task failed: Overloaded, please wa")
  assert.equal(notice("Sandbox ran out of memory. Try a smaller build."), "The task failed: Sandbox ran out of memory. Try a smaller build.")
  assert.equal(notice("ACP adapter 'codex' timed out during prompt (no activity)"),
    "The task failed: ACP adapter 'codex' timed out during prompt (no activity)")
})

test("a reason cannot ping anyone, leak a credential or run on", () => {
  assert.equal(notice("Denied <!channel> for Bearer abc.def and sk-live12345 at https://user:pw@host/x"),
    "The task failed: Denied !channel for [redacted] and [redacted] at https://[redacted]host/x")
  assert.ok(notice("x ".repeat(1000))!.length < 330)
})

test("a run without a usable error keeps the generic notice", () => {
  for (const error of [null, "", "  ", "{}"]) assert.equal(notice(error), undefined)
})

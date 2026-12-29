import assert from "node:assert/strict"
import { test } from "node:test"
import { failureNotice } from "./failure.js"
import { formatSlackReply } from "./workspace.js"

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
    "The task failed: Denied !channel for [redacted] and [redacted] at [link]")
  assert.ok(notice("x ".repeat(1000))!.length < 330)
})

test("labeled credentials are redacted while ordinary words and counts stay", () => {
  for (const [error, reason] of [
    ["Rejected password=correct horse battery", "Rejected [redacted]"],
    ["Rejected password: 123456", "Rejected [redacted]"],
    ['Rejected {"client_secret": "a b c"}', 'Rejected {"[redacted]'],
    ['Rejected {\\"password\\":\\"abc\\"}', 'Rejected {\\"[redacted]'],
    ["Rejected AWS_SECRET_ACCESS_KEY=abc/def", "Rejected [redacted]"],
    ["Rejected Authorization: Bearer abc", "Rejected [redacted]"],
    ["Rejected Authorization: Token abc def", "Rejected [redacted]"],
    ["Rejected Bearer token abc", "Rejected [redacted]"],
    ["Incorrect API key provided: abc.", "Incorrect [redacted]"],
    [`Invalid key. Key Hash (Token) =${"88dc28d0".repeat(8)}. Unable to find it`, "Invalid key. Key Hash ([redacted]"],
    [`Unknown key ${"88dc28d0".repeat(8)}`, "Unknown key [redacted]"],
    ["Basic authentication required", "Basic authentication required"],
    ["Bearer token is missing.", "Bearer token is missing."],
    ["Too many tokens: 210000", "Too many tokens: 210000"],
    ["Too many API tokens: 210000", "Too many API tokens: 210000"],
    ["Unsupported tokenizer: cl100k", "Unsupported tokenizer: cl100k"],
    ["Unsupported monkey: abc", "Unsupported monkey: abc"],
    ["Unsupported keyword: abc", "Unsupported keyword: abc"],
    ["Adapter failed: KeyError: 'choices'", "Adapter failed: KeyError: 'choices'"],
    ["Adapter failed: TokenExpiredException: sign in again", "Adapter failed: TokenExpiredException: sign in again"],
    ["Adapter failed: KeyError: password=abc", "Adapter failed: KeyError: [redacted]"],
    ["Rejected sessionKey: abc", "Rejected [redacted]"],
    ["Rejected keyMaterial=abc", "Rejected [redacted]"],
    ["Rejected signing-key: abc", "Rejected [redacted]"],
    ["Too long (max_tokens=4096)", "Too long (max_tokens=4096)"],
    ["POST /v1/chat/completions is not supported", "POST /v1/chat/completions is not supported"],
  ]) assert.equal(notice(error), `The task failed: ${reason}`)
})

test("a huge or repetitive error is cleaned quickly", () => {
  const start = performance.now()
  for (const error of ["a-".repeat(100_000), `Failed ${"key ".repeat(50_000)}`,
    `Failed ${"key-".repeat(498)}`, `Failed ${"tokens-".repeat(284)}`]) notice(error)
  assert.ok(performance.now() - start < 1_000)
  assert.equal(notice(`Failed ${"word ".repeat(500)}`), undefined)
})

test("a posted reason has no links", () => {
  for (const error of ["Please [sign in](https://evil.example/x?sig=1)", "Please [sign in](evil.example)", "See https://evil.example/x",
    "See www.evil.example/x", "Ask me@evil.example/x"]) {
    assert.doesNotMatch(formatSlackReply(notice(error)!), /[<>]|evil\.example\/x/)
  }
})

test("internal diagnostics keep the generic notice", () => {
  for (const error of [
    'Runner error (500): {"message":"Something broke"}',
    'Checkpoint failed (500): {"message":"Upload refused"}',
    "connect ECONNREFUSED 10.0.12.4:8787",
    "getaddrinfo ENOTFOUND db.example.com",
    "Could not reach moyai-postgres.moyai.svc",
    "ENOENT: no such file or directory, open '/home/agent/.codex/auth.json'",
    'duplicate key value violates unique constraint "runs_pkey"',
    "Could not read /nix/store/config",
    "Could not read ~/config",
    "Could not read ./v1/chat/config",
    "Unexpected token at lifecycle.ts:3201",
  ]) assert.equal(notice(error), undefined, error)
})

test("a run without a usable error keeps the generic notice", () => {
  for (const error of [null, "", "  ", "{}"]) assert.equal(notice(error), undefined)
})

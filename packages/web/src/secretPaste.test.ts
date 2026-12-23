import assert from "node:assert/strict"
import { test } from "node:test"
import { savePastedSecrets, vaultPaste } from "./secretPaste.js"

// Built at run time so no credential-shaped literal sits in the repository.
const openai = `sk-proj-${"a1B2".repeat(12)}`
const anthropic = `sk-ant-api03-${"Zz9".repeat(12)}`
const litellm = `sk-${"q7Rt".repeat(6)}`
const github = `ghp_${"A1b2".repeat(9)}`
const aws = `AKIA${"Q2W3".repeat(4)}`

test("a pasted key becomes a reference to a named secret", () => {
  assert.deepEqual(vaultPaste(openai), {
    text: "$MOYAI_SECRET_OPENAI_API_KEY", secrets: [{ name: "OPENAI_API_KEY", value: openai }],
  })
  assert.deepEqual(vaultPaste(` ${anthropic}\n`).secrets, [{ name: "ANTHROPIC_API_KEY", value: anthropic }])
  assert.deepEqual(vaultPaste(litellm).secrets, [{ name: "API_KEY", value: litellm }])
  assert.deepEqual(vaultPaste(github).secrets, [{ name: "GITHUB_TOKEN", value: github }])
  assert.deepEqual(vaultPaste(aws).secrets, [{ name: "AWS_ACCESS_KEY_ID", value: aws }])
})

test("keys inside longer text are replaced and the rest is kept", () => {
  const pasted = vaultPaste(`curl -H "Authorization: Bearer ${openai}" https://example.test\nand again ${openai} with ${github}.`)
  assert.equal(pasted.text,
    'curl -H "Authorization: Bearer $MOYAI_SECRET_OPENAI_API_KEY" https://example.test\nand again $MOYAI_SECRET_OPENAI_API_KEY with $MOYAI_SECRET_GITHUB_TOKEN.')
  assert.deepEqual(pasted.secrets.map(secret => secret.name), ["OPENAI_API_KEY", "GITHUB_TOKEN"])
})

test("an assignment names the secret", () => {
  const pasted = vaultPaste(`export LITELLM_MASTER_KEY="${litellm}"\n{"api_key": "${openai}"}`)
  assert.equal(pasted.text, 'export LITELLM_MASTER_KEY="$MOYAI_SECRET_LITELLM_MASTER_KEY"\n{"api_key": "$MOYAI_SECRET_API_KEY"}')
  assert.deepEqual(pasted.secrets, [{ name: "LITELLM_MASTER_KEY", value: litellm }, { name: "API_KEY", value: openai }])
})

test("a paste never reuses a saved or just-assigned name", () => {
  assert.equal(vaultPaste(openai, ["OPENAI_API_KEY", "OPENAI_API_KEY_2"]).secrets[0].name, "OPENAI_API_KEY_3")
  const other = `sk-proj-${"z9Y8".repeat(12)}`
  assert.deepEqual(vaultPaste(`${openai} ${other}`).secrets.map(secret => secret.name), ["OPENAI_API_KEY", "OPENAI_API_KEY_2"])
  const long = `${"A".repeat(64)}=${litellm}`
  assert.equal(vaultPaste(long, ["A".repeat(64)]).secrets[0].name, `${"A".repeat(60)}_2`)
})

test("ordinary text is left alone", () => {
  for (const text of [
    "fix the task-runner and the sk-loading-spinner-wrapper class",
    "see https://github.com/BerriAI/moyai/pull/1748 and commit 576cc37d0e4525b81fadc339bc9ac6e03c90a785",
    "risk-1234 is a ticket, AKIAevatar is not a key",
    "",
  ]) assert.deepEqual(vaultPaste(text), { text, secrets: [] })
})

test("saving stores every key under a free name before returning the text", async () => {
  const saved: [string, string][] = []
  const result = await savePastedSecrets(`${openai} ${github}`, async () => ({ names: ["OPENAI_API_KEY"] }),
    async (name, value) => { saved.push([name, value]) })
  assert.deepEqual(saved, [["OPENAI_API_KEY_2", openai], ["GITHUB_TOKEN", github]])
  assert.deepEqual(result, { text: "$MOYAI_SECRET_OPENAI_API_KEY_2 $MOYAI_SECRET_GITHUB_TOKEN", names: ["OPENAI_API_KEY_2", "GITHUB_TOKEN"] })
  await assert.rejects(savePastedSecrets(openai, async () => ({ names: [] }), async () => { throw new Error("Save failed") }), /Save failed/)
})

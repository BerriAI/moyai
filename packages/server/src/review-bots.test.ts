import assert from "node:assert/strict"
import { it } from "node:test"
import { isReviewBotCheck, reviewBots } from "./review-bots.js"

const head = "64f4d0efd3f7fba3129d59b7b47a6381ed3bc4b4"
const older = "36e442670af8f1bef551c2b79f1c4b34c9c597cf"
// Trimmed from Greptile's comment on BerriAI/moyai#1632.
const greptile = (sha: string, score = 5, login = "greptile-apps[bot]") => ({
  user: { login }, html_url: "https://github.test/comment",
  body: `<!-- greptile_summary -->\n\n<h2>Confidence Score: ${score}/5</h2>\n\n<!-- greptile_confidence_score:${score} -->\n\n<sub>Reviews (5) · Last reviewed commit: ["Refuse effort changes while the composer..."](https://github.com/berriai/moyai/commit/${sha}) · [Reviewed by Greptile v5](https://www.greptile.com/)</sub>`,
})
const run = (name: string, conclusion: string | null, status = "completed", id = 1, slug = name.startsWith("Veria") ? "veria-ai" : "cursor") =>
  ({ id, name, status, conclusion, app: { slug } })
const states = (input: Partial<Parameters<typeof reviewBots>[0]>) =>
  reviewBots({ headSha: head, checkRuns: [], comments: [], reviews: [], ...input }).map(bot => [bot.name, bot.state])

it("passes Greptile only for a full score on the latest commit", () => {
  assert.deepEqual(states({ comments: [greptile(head)] }), [["Greptile", "passed"]])
  assert.deepEqual(states({ comments: [greptile(head, 4)] }), [["Greptile", "findings"]])
  assert.deepEqual(states({ comments: [greptile(older)] }), [["Greptile", "outdated"]])
  assert.deepEqual(states({ comments: [greptile(older), greptile(head)] }), [["Greptile", "passed"]])
})

it("does not pass a summary it cannot read, or one posted by someone else", () => {
  assert.deepEqual(states({ comments: [{ ...greptile(head), body: "<!-- greptile_summary --> Reviewing" }] }), [["Greptile", "outdated"]])
  assert.deepEqual(states({ comments: [greptile(head, 5, "someone")] }), [])
  assert.deepEqual(states({ comments: [{ ...greptile(head), body: "A new format" }] }), [["Greptile", "outdated"]])
  assert.deepEqual(states({ reviews: [{ user: { login: "greptile-apps[bot]" } }] }), [["Greptile", "outdated"]])
})

it("reads Bugbot's neutral result as findings", () => {
  assert.deepEqual(states({ checkRuns: [run("Cursor Bugbot", "neutral")] }), [["Bugbot", "findings"]])
  assert.deepEqual(states({ checkRuns: [run("Cursor Bugbot", "success")] }), [["Bugbot", "passed"]])
  assert.deepEqual(states({ checkRuns: [run("Cursor Bugbot", "neutral"), run("Cursor Bugbot", null, "in_progress", 2)] }), [["Bugbot", "running"]])
  assert.deepEqual(states({ checkRuns: [run("Veria AI - PR Review", "success"), run("verify", "failure")] }), [["Veria", "passed"]])
})

it("ignores another app's check with a bot's name", () => {
  const imposter = run("Cursor Bugbot", "success", "completed", 2, "github-actions")
  assert.deepEqual(states({ checkRuns: [run("Cursor Bugbot", "neutral"), imposter] }), [["Bugbot", "findings"]])
  assert.equal(isReviewBotCheck(imposter), false)
})

it("asks for another look when a bot only reviewed an earlier commit", () => {
  assert.deepEqual(states({ reviews: [{ user: { login: "cursor[bot]" } }] }), [["Bugbot", "outdated"]])
  assert.deepEqual(states({}), [])
})

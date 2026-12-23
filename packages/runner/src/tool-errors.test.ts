import assert from "node:assert/strict"
import { it } from "node:test"
import { toolErrorContent } from "@moyai/shared"
import { readToolErrorClass } from "./tool-errors.js"

it("reads upstream error classes only for the matching MCP tool", () => {
  const cases = [
    ["mcp__moyai__open_pull_request", "github.open_pull_request_http_503_github_api_error"],
    ["moyai: github_pr_checks", "github.pr_checks_http_403_rate_limited"],
    ["mcp__moyai__github_comment_on_issue", "github.comment_on_issue_http_422_validation_failed"],
    ["moyai: github_submit_pr_review", "github.submit_pr_review_unexpected_error"],
    ["mcp__orchestration__moyai_api", "orchestration.moyai_api.get.sessions_id.404"],
    ["orchestration: moyai_api", "orchestration.moyai_api.post.bots.400"],
    ["mcp__orchestration__moyai_api", "orchestration.moyai_api.get.bots.failed"],
  ]
  for (const [tool, errorClass] of cases as [string, string][]) {
    const { text } = toolErrorContent(errorClass, "safe detail")
    assert.equal(readToolErrorClass(tool, text), errorClass)
    assert.equal(readToolErrorClass("other: " + tool, text), undefined)
  }
})

it("rejects unknown reasons, incorrect tools, and malformed statuses or routes", () => {
  const cases = [
    ["mcp__moyai__github_pr_checks", "github.pr_checks_http_403_arbitrary"],
    ["moyai: github_pr_checks", "github.comment_on_issue_http_403_access_denied"],
    ["moyai: github_not_a_tool", "github.not_a_tool_http_403_access_denied"],
    ["moyai: github_pr_checks\n", "github.pr_checks_http_403_access_denied"],
    ["mcp__orchestration__moyai_api", "orchestration.moyai_api.get.sessions_id.200"],
    ["mcp__orchestration__moyai_api", "orchestration.moyai_api.get.sessions/id.404"],
    ["mcp__orchestration__moyai_api", "orchestration.moyai_api.get." + "a".repeat(65) + ".404"],
    ["mcp__orchestration__moyai_api", "orchestration.moyai_api.get.sessions_id.error"],
    ["orchestration: read_session", "orchestration.moyai_api.get.sessions_id.404"],
    ["orchestration: read_session", "orchestration.moyai_api.get.bots.failed"],
  ]
  for (const [tool, errorClass] of cases as [string, string][]) {
    assert.equal(readToolErrorClass(tool, toolErrorContent(errorClass, "").text), undefined)
  }
})

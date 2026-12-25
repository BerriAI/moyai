import assert from "node:assert/strict"
import { it } from "node:test"
import { githubToolActions, toolErrorContent } from "@moyai/shared"
import { invalidArgumentFields, readToolErrorClass } from "./tool-errors.js"

it("reads server-classified GitHub errors for every tool action in both tool name forms", () => {
  for (const action of githubToolActions) {
    const tool = action === "open_pull_request" ? action : `github_${action}`
    for (const errorClass of [
      `github.${action}_http_404_not_found`,
      `github.${action}_http_429_rate_limited`,
      `github.${action}_invalid_arguments`,
      `github.${action}_github_transport_error`,
      `github.${action}_invalid_github_response`,
    ]) {
      const { text } = toolErrorContent(errorClass, "safe guidance")
      assert.equal(readToolErrorClass(`mcp__moyai__${tool}`, text), errorClass)
      assert.equal(readToolErrorClass(`moyai: ${tool}`, text), errorClass)
    }
  }
})

it("reads upstream error classes only for the matching MCP tool", () => {
  const cases = [
    ["mcp__moyai__open_pull_request", "github.open_pull_request_http_503_github_api_error"],
    ["moyai: github_pr_checks", "github.pr_checks_http_403_rate_limited"],
    ["mcp__moyai__github_comment_on_issue", "github.comment_on_issue_http_422_validation_failed"],
    ["moyai: github_submit_pr_review", "github.submit_pr_review_unexpected_error"],
    ["mcp__orchestration__moyai_api", "orchestration.moyai_api.get.sessions_id.404"],
    ["orchestration: moyai_api", "orchestration.moyai_api.post.bots.400"],
    ["mcp__orchestration__moyai_api", "orchestration.moyai_api.get.bots.failed"],
    ["mcp__orchestration__moyai_api", "orchestration.moyai_api.post.bots_id_slack_channels.slack_channel_not_allowed.403"],
    ["orchestration: moyai_api", `orchestration.moyai_api.delete.${"a".repeat(64)}.slack_channel_not_allowed.403`],
    ["orchestration: read_feed", "orchestration.not_found_or_inaccessible"],
    ["mcp__slack_files__send_file", "slack.file_invalid_metadata"],
    ["slack_files: send_file", "slack.file_invalid_destination"],
    ["mcp__slack_files__send_file", "slack.file_invalid_framing"],
    ["mcp__slack_files__send_file", "slack.file_request_id_conflict"],
    ["mcp__slack_files__send_file", "slack.file_slack_rejected"],
  ]
  for (const [tool, errorClass] of cases as [string, string][]) {
    const { text } = toolErrorContent(errorClass, "safe detail")
    assert.equal(readToolErrorClass(tool, text), errorClass)
    assert.equal(readToolErrorClass("other: " + tool, text), undefined)
  }
})

it("reads 1Password error classes for both tools in every tool name form", () => {
  for (const tool of ["list_onepassword", "use_onepassword_field"]) {
    for (const errorClass of ["onepassword.no_match", "onepassword.unavailable", "onepassword.lookup_failed", "onepassword.cancelled",
      "onepassword.access_denied", "onepassword.invalid_request", "onepassword.upstream_error"]) {
      const { text } = toolErrorContent(errorClass, "safe guidance")
      assert.equal(readToolErrorClass(`mcp__onepassword__${tool}`, text), errorClass)
      assert.equal(readToolErrorClass(`onepassword: ${tool}`, text), errorClass)
      assert.equal(readToolErrorClass(`onepassword · ${tool}`, text), errorClass)
      assert.equal(readToolErrorClass(`other: ${tool}`, text), undefined)
    }
    assert.equal(readToolErrorClass(`mcp__onepassword__${tool}`, toolErrorContent("skills.not_found", "").text), undefined)
  }
})

it("reads skills error classes for load_skill and search_skills in every tool name form", () => {
  for (const tool of ["load_skill", "search_skills"]) {
    for (const errorClass of [
      "skills.access_denied", "skills.not_found", "skills.rate_limited",
      "skills.hub_unavailable", "skills.archive_invalid", "skills.load_failed", "skills.invalid_name",
    ]) {
      const { text } = toolErrorContent(errorClass, "safe guidance")
      assert.equal(readToolErrorClass(`mcp__skills__${tool}`, text), errorClass)
      assert.equal(readToolErrorClass(`skills: ${tool}`, text), errorClass)
      assert.equal(readToolErrorClass(`skills · ${tool}`, text), errorClass)
      assert.equal(readToolErrorClass(`other: ${tool}`, text), undefined)
    }
    assert.equal(readToolErrorClass(`mcp__skills__${tool}`, toolErrorContent("skills.management_network_error", "").text), undefined)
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

it("names the rejected fields of an MCP input-schema failure without repeating argument values", () => {
  const prefix = "MCP error -32602: Input validation error: Invalid arguments for tool record_metric: "
  assert.equal(invalidArgumentFields(prefix + "Required at points"), "points: required")
  assert.equal(invalidArgumentFields(prefix + "Expected number, received string at points[0].value"),
    "points[0].value: expected number, received string")
  assert.equal(invalidArgumentFields(prefix + "Expected array, received string at points\nRequired at id\ntoken=private"),
    "points: expected array, received string; id: required")
  // Issue text that can quote the caller's input is reduced to the field path.
  assert.equal(invalidArgumentFields(prefix + "Invalid enum value. Expected 'update' | 'win', received 'private-value' at kind"), "kind: invalid")
  assert.equal(invalidArgumentFields(prefix + "Unrecognized key(s) in object: 'private-key'"), undefined)
  assert.equal(invalidArgumentFields(prefix + "a\nb\nc\nRequired at id"), undefined)
  assert.equal(invalidArgumentFields(prefix + ["a", "b", "c", "d"].map(name => "Required at " + name).join("\n")),
    "a: required; b: required; c: required")
  assert.equal(invalidArgumentFields('{"error":"Invalid arguments for child session"}'), undefined)
  // A name under another name can be a map key the caller chose, so it is not exported.
  assert.equal(invalidArgumentFields(prefix + "Expected string, received number at labels.sk_live_private"), "labels.*: expected string, received number")
  assert.equal(invalidArgumentFields(prefix + "Required at env.PRIVATE.value"), "env.*: required")
  assert.equal(invalidArgumentFields(prefix + "Required at rows[0].key9private"), "rows[0].*: required")
  assert.equal(invalidArgumentFields(prefix + "Required at rows[0].meta.private"), "rows[0].meta.*: required")
  assert.equal(invalidArgumentFields(prefix + "Required at grid[1][2].value"), "grid[1][2].value: required")
})

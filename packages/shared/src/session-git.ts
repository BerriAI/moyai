import { z } from "zod"
import type { SessionStatus } from "./sessions.js"

export function canUseSessionGit(status: SessionStatus) {
  return status === "idle" || status === "failed" || status === "running" || status === "waiting_approval"
}

const githubActionErrorReasons = [
  "invalid_arguments", "access_denied", "rate_limited", "not_found",
  "conflict", "validation_failed", "unavailable", "failed",
] as const
export const githubActionFailures = {
  workflow_runs: githubActionErrorReasons,
  merge_pr: [...githubActionErrorReasons, "not_mergeable"],
  close_pr: githubActionErrorReasons,
} as const

export const githubToolActions = [
  "open_pull_request",
  "list_repos", "repo_info", "branch_protection", "fetch_pr_template", "list_prs",
  "view_pr", "pr_events", "update_pr", "mark_pr_ready", "convert_pr_to_draft",
  "close_pr", "reopen_pr", "merge_pr", "add_labels", "remove_labels",
  "request_reviewers", "add_assignees", "remove_assignees", "comment_on_pr", "edit_comment",
  "delete_comment", "submit_pr_review", "pr_checks", "commit_checks", "ci_job_logs",
  "workflow_runs", "list_issues", "view_issue", "create_issue", "update_issue",
  "comment_on_issue", "list_discussions", "view_discussion", "comment_on_discussion", "list_labels", "create_label", "list_releases", "create_release",
] as const
export type GitHubToolAction = typeof githubToolActions[number]

const githubToolActionsSet = new Set<string>(githubToolActions)
const githubToolErrorReasons = new Set<string>([
  ...githubActionErrorReasons, ...Object.values(githubActionFailures).flat(),
  "unexpected_error", "repo_outside_grant", "credential_handoff_required", "request_rejected",
  "github_timeout", "github_transport_error", "github_not_connected", "github_auth_expired", "github_access_denied",
  "github_rate_limited", "github_api_error", "github_validation_failed", "invalid_github_response",
  "app_permission_missing", "app_not_installed", "app_missing_contents_write", "repo_outside_org", "repo_not_found",
  "repo_archived", "repo_write_denied", "user_lacks_push", "default_branch_head", "existing_pr_base_mismatch",
  "no_commits", "pr_already_exists", "base_branch_not_found", "automation_initiator", "turn_inactive",
  "workspace_inactive", "workspace_changed", "workspace_changed_before_push", "runner_unreachable",
  "runner_unauthorized", "request_body_limit", "missing_objects", "invalid_rebase_response", "legacy_handoff_grant",
  "original_requester_unverified", "handoff_missing_base_branch", "handoff_invalid", "handoff_only_turn",
  "github_repository_mismatch", "github_installation_token_failed", "installation_not_authorized", "github_oauth_failed", "api_transport_error",
  "log_download_transport_error", "log_download_failed", "invalid_log_download_url",
])

export function isGitHubToolErrorReason(reason: string) {
  return githubToolErrorReasons.has(reason) || RunnerGitPushConflictReason.safeParse(reason).success
}

export function matchesGitHubToolErrorClass(name: string, errorClass: string) {
  const namespace = /^(?:mcp__moyai__|moyai: )/.exec(name)?.[0]
  if (!namespace) return false
  const tool = name.slice(namespace.length)
  if (tool !== "open_pull_request" && !tool.startsWith("github_")) return false
  const action = tool === "open_pull_request" ? tool : tool.slice("github_".length)
  const prefix = `github.${action}_`
  if (!githubToolActionsSet.has(action) || !errorClass.startsWith(prefix)) return false
  return isGitHubToolErrorReason(errorClass.slice(prefix.length).replace(/^http_[1-5]\d{2}_/, ""))
}

const gitCommandMs = 5_000
const scanMs = 7_000
const pushPrefetchMs = 10_000
const pushMs = 45_000
const handoffMs = 45_000
const requestMarginMs = 5_000
export const SESSION_GIT_TIMEOUTS = {
  commandMs: gitCommandMs,
  scanMs,
  pushPrefetchMs,
  pushMs,
  handoffMs,
  statusRequestMs: scanMs + requestMarginMs,
  pushRequestMs: scanMs + 2 * gitCommandMs + pushPrefetchMs + pushMs + requestMarginMs,
  rebaseRequestMs: scanMs + 6 * gitCommandMs + 4 * pushMs + requestMarginMs,
  handoffRequestMs: handoffMs + requestMarginMs,
}

export const GitHubRepoName = z.string().regex(/^[\w-]+\/[\w.-]+$/)
  .refine(name => !name.endsWith("/.") && !name.endsWith("/.."), "Invalid GitHub repository name")
  .describe('Repository in "owner/repo" format')

/**
 * Repository key accepted from agents: bare "owner/name" for GitHub, or
 * "host/group[/subgroup...]/project" for providers like GitLab. The host must
 * contain a dot, which GitHub owners cannot, so the two forms never overlap.
 */
export const GitRepoName = z.string().max(512)
  .regex(/^(?:[\w-]+\/[\w.-]+|[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?(?:\/[\w.-]+){2,21})$/i)
  .refine(name => name.split("/").every(part => part !== "." && part !== ".."), "Invalid repository name")

export const githubChecksErrorClasses = [
  "github.checks_repo_outside_grant", "github.checks_access_denied", "github.checks_not_found",
  "github.checks_rate_limited", "github.checks_request_rejected", "github.checks_unavailable",
] as const
export type GitHubChecksErrorClass = typeof githubChecksErrorClasses[number]

const commitId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const selection = z.object({
  path: z.string().min(1),
  repository: GitRepoName,
  branch: z.string().min(1),
  commit: commitId,
})

export const OpenSessionPullRequest = selection.extend({
  asOriginalRequester: z.boolean().optional(),
  handoffId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  baseBranch: z.string().trim().min(1).optional(),
  updateExisting: z.boolean().optional(),
  // When true, also PATCH the existing open PR's title and body. Must be explicitly set;
  // ordinary agent retries that only push commits must omit this.
  updateDescription: z.boolean().optional(),
  draft: z.boolean().optional(),
  title: z.string().trim().min(1).max(256),
  body: z.string().max(65_536),
})
export type OpenSessionPullRequest = z.infer<typeof OpenSessionPullRequest>

export const SessionGitRepository = selection.pick({ path: true, repository: true }).extend({
  branch: z.string().nullable(),
  // Advisory hint from the agent-writable workspace catalog; the server re-checks the default branch before opening a pull request.
  defaultBranch: z.string().min(1).max(255).optional(),
  dirty: z.boolean(),
  ahead: z.number().int().nonnegative().nullable(),
  upstream: z.string().nullable(),
  lastCommit: z.object({ id: commitId, subject: z.string(), body: z.string() }).nullable(),
  openPullRequest: z.object({ url: z.string(), baseBranch: z.string(), commit: commitId }).optional(),
})
export type SessionGitRepository = z.infer<typeof SessionGitRepository>

export const SessionGitStatus = z.object({
  repositories: SessionGitRepository.array(),
  truncated: z.boolean().default(false),
})
export type SessionGitStatus = z.infer<typeof SessionGitStatus>

export const SessionGitBinding = z.object({ sessionId: z.string().min(1), writerEpoch: z.number().int().positive() })
const gitRelayCapability = z.string().regex(/^[\w-]+$/)
const RunnerGitWrite = SessionGitBinding.merge(selection).extend({
  relay: z.object({ url: z.string().url(), capability: gitRelayCapability }),
  // When present, the push comes from an active run via the open_pull_request MCP tool.
  runId: z.string().optional(),
})
export const RunnerGitPush = RunnerGitWrite.extend({ readCapability: gitRelayCapability.optional() })
export const RunnerGitRebase = RunnerGitWrite
export const RunnerGitRebaseResult = z.object({
  ok: z.literal(true),
  commit: commitId,
})

/**
 * What to do when a push fails because the checkout lacks objects. It walks every commit the remote lacks without
 * skipping files other branches share, so it cannot miss an object the push needs.
 */
export const GIT_PUSH_MISSING_OBJECTS_GUIDANCE = "Objects the push needs are missing from the checkout, for example files a partial clone never downloaded. Fetch them by running this in the checkout, then try again: `git rev-list HEAD --not --remotes | git rev-list --quiet --objects --missing=print --no-walk --stdin | sed 's/^?//' | xargs -r git fetch origin`. Repeating the call without them fails the same way."

export const RunnerGitPushConflictReason = z.enum([
  "sandbox_mismatch", "push_in_progress", "stale_writer", "run_inactive", "desktop_in_use",
  "checkout_changed",
  "non_fast_forward", "rebase_dirty_worktree", "rebase_conflict", "rebase_failed",
])
export type RunnerGitPushConflictReason = z.infer<typeof RunnerGitPushConflictReason>

export const RunnerGitCheckoutMismatch = z.enum(["checkout_path", "checkout_origin", "checkout_branch", "checkout_head"])
export type RunnerGitCheckoutMismatch = z.infer<typeof RunnerGitCheckoutMismatch>

/** Full file patches stay well above the 8 KiB transcript previews but bounded in memory. */
export const SESSION_GIT_PATCH_LIMITS = { maxBytes: 1024 * 1024 }
export const SessionGitFilePatch = z.object({
  patch: z.string().max(Math.ceil(SESSION_GIT_PATCH_LIMITS.maxBytes / 3) * 4 + 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
})
export type SessionGitFilePatch = z.infer<typeof SessionGitFilePatch>

export const LocalHandoffInput = selection.extend({
  path: z.string().min(1).max(1024),
  branch: z.string().min(1).max(1024),
  base: commitId,
})
export type LocalHandoffInput = z.infer<typeof LocalHandoffInput>
export const RunnerLocalHandoff = SessionGitBinding.merge(LocalHandoffInput)
export type LocalHandoff = Omit<LocalHandoffInput, "path"> & { runId: string }

const workspacePath = z.string().min(1).max(1024)

export const SESSION_WORKSPACE_LIMITS = {
  entries: 500,
  changedFiles: 500,
  fileBytes: 256 * 1024,
  /** A whole file a parent session shares with a child it starts. */
  sharedFileBytes: 8 * 1024 * 1024,
}

export const SessionGitChange = z.object({
  file: workspacePath,
  status: z.enum(["added", "modified", "deleted", "renamed", "untracked"]),
  from: workspacePath.optional(),
})
export type SessionGitChange = z.infer<typeof SessionGitChange>

export const SessionGitChanges = z.object({
  files: SessionGitChange.array().max(SESSION_WORKSPACE_LIMITS.changedFiles),
  truncated: z.boolean(),
})
export type SessionGitChanges = z.infer<typeof SessionGitChanges>

export const SessionWorkspaceEntry = z.object({
  name: z.string().min(1).max(512),
  kind: z.enum(["dir", "file", "symlink", "other"]),
  size: z.number().int().nonnegative().optional(),
})
export type SessionWorkspaceEntry = z.infer<typeof SessionWorkspaceEntry>

export const SessionWorkspaceListing = z.object({
  entries: SessionWorkspaceEntry.array().max(SESSION_WORKSPACE_LIMITS.entries),
  truncated: z.boolean(),
})
export type SessionWorkspaceListing = z.infer<typeof SessionWorkspaceListing>

export const SessionWorkspaceFile = z.object({
  content: z.string().max(Math.ceil(SESSION_WORKSPACE_LIMITS.fileBytes / 3) * 4 + 4).regex(/^(?:[A-Za-z0-9+/]+={0,2})?$/),
  size: z.number().int().nonnegative(),
  truncated: z.boolean(),
  binary: z.boolean(),
})
export type SessionWorkspaceFile = z.infer<typeof SessionWorkspaceFile>

export const SessionSharedFile = SessionWorkspaceFile.extend({
  content: z.string().max(Math.ceil(SESSION_WORKSPACE_LIMITS.sharedFileBytes / 3) * 4 + 4).regex(/^(?:[A-Za-z0-9+/]+={0,2})?$/),
})

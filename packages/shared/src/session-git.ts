import { z } from "zod"
import type { SessionStatus } from "./sessions.js"

export function canUseSessionGit(status: SessionStatus) {
  return status === "idle" || status === "failed" || status === "running" || status === "waiting_approval"
}

const gitCommandMs = 5_000
const scanMs = 7_000
const pushMs = 45_000
const requestMarginMs = 5_000
export const SESSION_GIT_TIMEOUTS = {
  commandMs: gitCommandMs,
  scanMs,
  pushMs,
  statusRequestMs: scanMs + requestMarginMs,
  pushRequestMs: scanMs + 2 * gitCommandMs + pushMs + requestMarginMs,
}

export const GitHubRepoName = z.string().regex(/^[\w-]+\/[\w.-]+$/)
  .refine(name => !name.endsWith("/.") && !name.endsWith("/.."), "Invalid GitHub repository name")
const commitId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const selection = z.object({
  path: z.string().min(1),
  repository: GitHubRepoName,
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
export const RunnerGitPush = SessionGitBinding.merge(selection).extend({
  relay: z.object({ url: z.string().url(), capability: z.string().regex(/^[\w-]+$/) }),
  // When present, the push comes from an active run via the open_pull_request MCP tool.
  runId: z.string().optional(),
})

export const RunnerGitPushConflictReason = z.enum([
  "sandbox_mismatch", "push_in_progress", "stale_writer", "run_inactive", "desktop_in_use",
  "checkout_changed", "non_fast_forward",
])
export type RunnerGitPushConflictReason = z.infer<typeof RunnerGitPushConflictReason>

/** Full file patches stay well above the 8 KiB transcript previews but bounded in memory. */
export const SESSION_GIT_PATCH_LIMITS = { maxBytes: 1024 * 1024 }
export const SessionGitFilePatch = z.object({
  patch: z.string().max(Math.ceil(SESSION_GIT_PATCH_LIMITS.maxBytes / 3) * 4 + 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
})
export type SessionGitFilePatch = z.infer<typeof SessionGitFilePatch>

const workspacePath = z.string().min(1).max(1024)

export const SESSION_WORKSPACE_LIMITS = {
  entries: 500,
  changedFiles: 500,
  fileBytes: 256 * 1024,
  mediaBytes: 50 * 1024 * 1024,
}

// Only formats browsers render without running script; SVG and HTML are left out on purpose.
const WORKSPACE_MEDIA_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", m4a: "audio/mp4",
  aac: "audio/aac", flac: "audio/flac",
}

/** The content type a workspace file previews as, or undefined when it is not a supported image, video or audio file. */
export function workspaceMediaType(file: string): string | undefined {
  const name = file.split("/").at(-1) ?? ""
  const dot = name.lastIndexOf(".")
  return dot > 0 ? WORKSPACE_MEDIA_TYPES[name.slice(dot + 1).toLowerCase()] : undefined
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

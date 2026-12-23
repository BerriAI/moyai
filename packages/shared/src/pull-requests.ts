import { z } from "zod"

export const PullRequestRefSchema = z.object({
  repository: z.string().min(3).max(512),
  number: z.coerce.number().int().positive(),
}).strict()
export type PullRequestRef = z.infer<typeof PullRequestRefSchema>

export const PullRequestMergeMethodSchema = z.enum(["squash", "merge", "rebase"])
export type PullRequestMergeMethod = z.infer<typeof PullRequestMergeMethodSchema>

export const PullRequestActionSchema = z.discriminatedUnion("action", [
  PullRequestRefSchema.extend({
    action: z.literal("merge"),
    method: PullRequestMergeMethodSchema,
    /** The commit the user reviewed. A newer push refuses the merge. */
    headSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    /** Absent for a rebase, which keeps the branch's own commits. */
    commitTitle: z.string().trim().min(1).max(256).optional(),
  }),
  PullRequestRefSchema.extend({ action: z.literal("close") }),
  PullRequestRefSchema.extend({ action: z.literal("reopen") }),
])
export type PullRequestAction = z.infer<typeof PullRequestActionSchema>

/** GitHub's own verdict. "unstable" can merge, with a check that isn't required failing or still running. */
export type PullRequestMergeState = "ready" | "unstable" | "blocked" | "behind" | "conflicts" | "draft" | "checking"

export interface PullRequestFile {
  path: string
  /** The path before a rename. */
  from?: string
  status: "added" | "modified" | "deleted" | "renamed"
  /** Null when the host leaves the diff out without saying how large it is. */
  additions: number | null
  deletions: number | null
  /** Blob after the change, so a viewer can tell when a file changed again. */
  sha: string | null
  /** Unified hunks. Absent for binary files and diffs GitHub considers too large. */
  patch?: string
}

export interface PullRequestCheck {
  name: string
  state: "passed" | "failed" | "pending" | "skipped"
  url?: string
}

/** A review bot's result for the latest commit. "outdated" means it only reviewed an earlier one. */
export interface PullRequestBotReview {
  name: string
  state: "passed" | "findings" | "running" | "outdated"
  /** The bot's own score, when it gives one. */
  score?: string
  url?: string
}

export interface PullRequestReview {
  author: string
  state: "approved" | "changes_requested"
}

export interface PullRequestDetails {
  /** The Git host's product name, e.g. "GitHub" or "GitLab", for links and messages. */
  provider: string
  /** What the host calls it: "pull request" on GitHub, "merge request" on GitLab. */
  noun: string
  repository: string
  number: number
  url: string
  title: string
  /** Rendered and sanitized by GitHub, with image links the browser can load. */
  bodyHtml: string
  author: string
  state: "open" | "closed" | "merged"
  draft: boolean
  branch: string
  baseBranch: string
  headSha: string
  /** Null when some files have no count. */
  additions: number | null
  deletions: number | null
  changedFiles: number
  files: PullRequestFile[]
  /** Null when GitHub would not return them, so the page can say so instead of implying a pass. */
  checks: PullRequestCheck[] | null
  /** Bots that have looked at this pull request. Their check runs are left out of `checks`. */
  bots: PullRequestBotReview[] | null
  reviews: PullRequestReview[] | null
  mergeState: PullRequestMergeState
  /** Null when the repository's merge settings could not be read. */
  mergeMethods: PullRequestMergeMethod[] | null
  /** Whether the viewer's own linked GitHub account can change this pull request. */
  access: "write" | "read" | "not_connected" | "unavailable"
}

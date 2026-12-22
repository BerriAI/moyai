import { z } from "zod"

export const PullRequestRefSchema = z.object({
  repository: z.string().min(3).max(512),
  number: z.coerce.number().int().positive(),
}).strict()
export type PullRequestRef = z.infer<typeof PullRequestRefSchema>

export interface PullRequestFile {
  path: string
  /** The path before a rename. */
  from?: string
  status: "added" | "modified" | "deleted" | "renamed"
  additions: number
  deletions: number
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

export interface PullRequestReview {
  author: string
  state: "approved" | "changes_requested"
}

export interface PullRequestDetails {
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
  additions: number
  deletions: number
  changedFiles: number
  files: PullRequestFile[]
  /** Null when GitHub would not return them, so the page can say so instead of implying a pass. */
  checks: PullRequestCheck[] | null
  reviews: PullRequestReview[] | null
}

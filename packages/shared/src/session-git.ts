import { z } from "zod"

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
  title: z.string().trim().min(1).max(256),
  body: z.string().max(65_536),
})
export type OpenSessionPullRequest = z.infer<typeof OpenSessionPullRequest>

export const SessionGitRepository = selection.pick({ path: true, repository: true }).extend({
  branch: z.string().nullable(),
  dirty: z.boolean(),
  ahead: z.number().int().nonnegative().nullable(),
  upstream: z.string().nullable(),
  lastCommit: z.object({ id: commitId, subject: z.string(), body: z.string() }).nullable(),
})
export type SessionGitRepository = z.infer<typeof SessionGitRepository>

export const SessionGitBinding = z.object({ sessionId: z.string().min(1), writerEpoch: z.number().int().positive() })
export const RunnerGitPush = SessionGitBinding.merge(selection).extend({ token: z.string().min(1) })

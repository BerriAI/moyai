import type { PullRequestCheck, PullRequestDetails, PullRequestFile, PullRequestMergeMethod, PullRequestRef, Session, SessionPullRequestSummary } from "@moyai/shared"

/** GitHub keys are "owner/name". Other Git hosts start with a host and keep their plain links. */
export function reviewablePullRequests(pullRequests: SessionPullRequestSummary[] = []): PullRequestRef[] {
  return pullRequests.filter(pr => pr.repository.split("/").length === 2)
    .map(pr => ({ repository: pr.repository, number: pr.prNumber }))
}

export const pullRequestKey = (pr: PullRequestRef) => `${pr.repository.toLowerCase()}#${pr.number}`

/** The session's own record of a checkout's pull request, which is what the panel can open. */
export function trackedPullRequest(session: Pick<Session, "pullRequests">, opened: { repository: string; url: string }) {
  const number = Number(/\/pull\/(\d+)$/.exec(opened.url)?.[1])
  return reviewablePullRequests(session.pullRequests)
    .find(pr => pullRequestKey(pr) === pullRequestKey({ repository: opened.repository, number }))
}

/** Changed lines, not files: a one-line edit across many files is still quick to read. */
export function pullRequestSize({ additions, deletions }: Pick<PullRequestDetails, "additions" | "deletions">) {
  const lines = additions + deletions
  return lines < 250 ? "Small" : lines < 1_000 ? "Medium" : "Large"
}

type Tone = "success" | "danger" | "warning" | "muted"
export interface Fact { value: string; detail: string; tone: Tone }

export function checksFact(checks: PullRequestCheck[] | null): Fact {
  if (!checks) return { value: "Unavailable", detail: "GitHub didn’t return them", tone: "muted" }
  const counted = checks.filter(check => check.state !== "skipped")
  const failed = counted.filter(check => check.state === "failed")
  const pending = counted.filter(check => check.state === "pending").length
  const passed = counted.length - failed.length - pending
  if (failed.length) return { value: `${failed.length} failed`, detail: failed.map(check => check.name).join(", "), tone: "danger" }
  if (pending) return { value: "Running", detail: `${passed} of ${counted.length} passed`, tone: "warning" }
  if (!counted.length) return { value: "None", detail: "No checks ran", tone: "muted" }
  return { value: "Passed", detail: `${passed} of ${counted.length}`, tone: "success" }
}

export function reviewFact(reviews: PullRequestDetails["reviews"]): Fact {
  if (!reviews) return { value: "Unavailable", detail: "GitHub didn’t return them", tone: "muted" }
  const names = (state: string) => reviews.filter(review => review.state === state).map(review => review.author).join(", ")
  const blocked = names("changes_requested")
  if (blocked) return { value: "Changes requested", detail: blocked, tone: "danger" }
  const approved = names("approved")
  return approved ? { value: "Approved", detail: approved, tone: "success" }
    : { value: "None yet", detail: "Nobody has approved", tone: "muted" }
}

/** Screenshots in the description. Badges are SVGs, which GitHub proxies but keeps the original address of. */
export function descriptionImages(html: string): { src: string; alt: string }[] {
  const seen = new Set<string>()
  return [...new DOMParser().parseFromString(html, "text/html").querySelectorAll("img")].flatMap(img => {
    const src = img.getAttribute("src") ?? ""
    const original = img.getAttribute("data-canonical-src") ?? src
    if (!/^https:\/\//i.test(src) || /\.svg(?:[?#]|$)/i.test(original) || /^https:\/\/img\.shields\.io\//i.test(original) || seen.has(src)) return []
    seen.add(src)
    return [{ src, alt: img.getAttribute("alt") ?? "" }]
  })
}

/** Files under their folder, in GitHub's order. */
export function filesByFolder(files: PullRequestFile[]) {
  const folders = new Map<string, PullRequestFile[]>()
  for (const file of files) {
    const folder = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : ""
    folders.set(folder, [...folders.get(folder) ?? [], file])
  }
  return [...folders].map(([folder, items]) => ({ folder, files: items }))
}

function textHash(text: string) {
  let hash = 0
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash, 31) + text.charCodeAt(index) | 0
  return hash
}

/** A file counts as viewed only while its diff is the one that was viewed. A new base branch can change it too. */
export type ViewedFiles = Record<string, string>
export const viewMark = (file: PullRequestFile) => [file.status, file.from ?? "", file.sha ?? "", textHash(file.patch ?? "")].join(":")
export const isViewed = (viewed: ViewedFiles, file: PullRequestFile) => viewed[file.path] === viewMark(file)

export const mergeLabels: Record<PullRequestMergeMethod, string> = {
  squash: "Squash and merge", merge: "Create a merge commit", rebase: "Rebase and merge",
}

/** Why Close, Reopen and Merge are off, whatever state the pull request is in. */
export const accessNotes: Record<PullRequestDetails["access"], string | undefined> = {
  write: undefined,
  read: "You need write access to change this pull request",
  not_connected: "Connect your GitHub account in Integrations to change this pull request",
  unavailable: "Your GitHub access couldn’t be checked. Refresh to try again",
}

/** What the footer says, and whether Merge is offered. GitHub's verdict decides; checks and reviews only explain it. */
export function mergeStatus(details: Pick<PullRequestDetails, "mergeState" | "mergeMethods" | "access" | "checks" | "reviews" | "baseBranch">): Fact & { canMerge: boolean } {
  const blocked = (detail: string, value = "Merge blocked") => ({ value, detail, tone: "danger" as const, canMerge: false })
  const failed = details.checks?.filter(check => check.state === "failed").map(check => check.name).join(", ")
  const running = details.checks?.some(check => check.state === "pending")
  switch (details.mergeState) {
    case "draft": return { value: "Draft", detail: "Mark it ready on GitHub before merging", tone: "muted", canMerge: false }
    case "checking": return { value: "Checking", detail: "GitHub is working out whether it can merge", tone: "warning", canMerge: false }
    case "conflicts": return blocked(`Conflicts with ${details.baseBranch}`)
    case "behind": return blocked(`The branch is behind ${details.baseBranch}`)
    case "blocked": {
      const changes = details.reviews?.filter(review => review.state === "changes_requested").map(review => review.author).join(", ")
      return blocked(changes ? `${changes} requested changes` : failed ? `${failed} failed`
        : running ? "Checks are still running" : "GitHub’s branch rules aren’t met, often a missing approval")
    }
  }
  const canMerge = details.access === "write" && Boolean(details.mergeMethods?.length)
  if (!details.mergeMethods && details.access === "write") {
    return { value: "Can’t merge yet", detail: "The repository’s merge settings couldn’t be loaded. Refresh to try again", tone: "muted", canMerge }
  }
  if (!details.mergeMethods?.length && details.access === "write") return blocked("The repository’s rules allow no merge method")
  if (details.mergeState === "unstable") {
    return { value: "Can merge", detail: failed ? `${failed} failed, but isn’t required` : "Some optional checks haven’t finished", tone: "warning", canMerge }
  }
  return { value: "Ready to merge", detail: "GitHub’s merge rules are met", tone: "success", canMerge }
}

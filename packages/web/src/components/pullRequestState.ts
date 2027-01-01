import type { PullRequestBotReview, PullRequestCheck, PullRequestDetails, PullRequestFile, PullRequestMergeMethod, PullRequestRef, Session, SessionPullRequestSummary } from "@moyai/shared"

/** Every connected Git host opens in the panel. The server reads each through its own provider. */
export function reviewablePullRequests(pullRequests: SessionPullRequestSummary[] = []): PullRequestRef[] {
  return pullRequests.map(pr => ({ repository: pr.repository, number: pr.prNumber }))
}

/** GitHub keys are "owner/name". Others start with their host, as GitLab's "host/group/project" does. */
/** GitHub repositories are owner/name. GitLab ones carry the host and at least one group, even on a single-label host. */
const onGitHub = (repository: string) => repository.split("/").length === 2
/** What each host calls one: "PR" on GitHub, "MR" on GitLab. */
export const changeNoun = (repository: string) => onGitHub(repository) ? "PR" : "MR"
export const hostName = (repository: string) => onGitHub(repository) ? "GitHub" : "GitLab"
/** "#7" on GitHub, "!7" on GitLab, as each host writes them. */
export const changeNumber = (repository: string, number: number) => `${onGitHub(repository) ? "#" : "!"}${number}`
export function pullRequestUrl({ repository, number }: PullRequestRef) {
  const path = repository.split("/").map(encodeURIComponent).join("/")
  return onGitHub(repository) ? `https://github.com/${path}/pull/${number}` : `https://${path}/-/merge_requests/${number}`
}

export const pullRequestKey = (pr: PullRequestRef) => `${pr.repository.toLowerCase()}#${pr.number}`

/** The session's own record of a checkout's pull request, which is what the panel can open. */
export function trackedPullRequest(session: Pick<Session, "pullRequests">, opened: { repository: string; url: string }) {
  const number = Number(/\/(?:pull|merge_requests)\/(\d+)$/.exec(opened.url)?.[1])
  return reviewablePullRequests(session.pullRequests)
    .find(pr => pullRequestKey(pr) === pullRequestKey({ repository: opened.repository, number }))
}

/** Did everything this session opened merge? `words` is the one line the sidebar row and the details card both show. */
export function shippedVerdict(pullRequests: SessionPullRequestSummary[] = []) {
  const total = pullRequests.length
  if (!total) return undefined
  const merged = pullRequests.filter(pr => pr.status === "merged").length
  // Only merged counts: an open, failing or closed pull request keeps the session from reading as shipped.
  const shipped = merged === total
  const noun = pullRequests.every(pr => changeNoun(pr.repository) === "MR") ? "MR" : "PR"
  const words = shipped ? `Shipped · ${total} ${noun}${total === 1 ? "" : "s"}`
    : total === 1 ? (pullRequests[0].status === "closed" ? "Closed, not merged" : "Open")
    : `${merged} of ${total} merged`
  return { shipped, merged, total, words }
}

/** Monday 00:00 in the reader's own time zone. */
export function startOfWeek(now: Date) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  start.setDate(start.getDate() - (start.getDay() + 6) % 7)
  return start
}

/**
 * Merged pull requests from sessions this person started this week, each counted once however many sessions touched it.
 * A summary carries no merge time, so a session started earlier whose pull request merged this week is left out: the count never overstates.
 */
export function shippedThisWeek(sessions: Pick<Session, "createdAt" | "pullRequests" | "sharedBy">[], now: Date) {
  const since = startOfWeek(now).getTime()
  const merged = new Set<string>()
  for (const session of sessions) {
    if (session.sharedBy || Date.parse(session.createdAt) < since) continue
    for (const pr of session.pullRequests ?? []) {
      if (pr.status === "merged") merged.add(pullRequestKey({ repository: pr.repository, number: pr.prNumber }))
    }
  }
  return merged.size
}

type Tone = "success" | "danger" | "warning" | "muted"
export interface Fact { value: string; detail: string; tone: Tone }

export function checksFact(checks: PullRequestCheck[] | null, host = "GitHub"): Fact {
  if (!checks) return { value: "Unavailable", detail: `${host} didn’t return them`, tone: "muted" }
  const counted = checks.filter(check => check.state !== "skipped")
  const failed = counted.filter(check => check.state === "failed")
  const pending = counted.filter(check => check.state === "pending").length
  const passed = counted.length - failed.length - pending
  if (failed.length) return { value: `${failed.length} failed`, detail: failed.map(check => check.name).join(", "), tone: "danger" }
  if (pending) return { value: "Running", detail: `${passed} of ${counted.length} passed`, tone: "warning" }
  if (!counted.length) return { value: "None", detail: "No checks ran", tone: "muted" }
  return { value: "Passed", detail: `${passed} of ${counted.length}`, tone: "success" }
}

/** GitHub reserves the suffix for apps. Their approval is not a person's, though their change request still blocks. */
const isBot = (review: { author: string }) => review.author.endsWith("[bot]")

export function reviewFact(reviews: PullRequestDetails["reviews"], host = "GitHub"): Fact {
  if (!reviews) return { value: "Unavailable", detail: `${host} didn’t return them`, tone: "muted" }
  const names = (state: string) => reviews.filter(review => review.state === state && !(state === "approved" && isBot(review))).map(review => review.author).join(", ")
  const blocked = names("changes_requested")
  if (blocked) return { value: "Changes requested", detail: blocked, tone: "danger" }
  const approved = names("approved")
  return approved ? { value: "Approved", detail: approved, tone: "success" }
    : { value: "None yet", detail: "", tone: "muted" }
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
export function accessNote({ access, provider = "GitHub", noun = "pull request" }: Pick<PullRequestDetails, "access"> & Partial<Pick<PullRequestDetails, "provider" | "noun">>) {
  return {
    write: undefined,
    read: `You need write access to change this ${noun}`,
    not_connected: `Connect your ${provider} account in Integrations to change this ${noun}`,
    unavailable: `Couldn’t check ${provider} access`,
  }[access]
}

/** What the footer says, and whether Merge is offered. GitHub's verdict decides; checks and reviews only explain it. */
export function mergeStatus(details: Pick<PullRequestDetails, "mergeState" | "mergeMethods" | "access" | "checks" | "reviews" | "baseBranch"> & Partial<Pick<PullRequestDetails, "provider">>): Fact & { canMerge: boolean } {
  const host = details.provider ?? "GitHub"
  const blocked = (detail: string, value = "Merge blocked") => ({ value, detail, tone: "danger" as const, canMerge: false })
  const failed = details.checks?.filter(check => check.state === "failed").map(check => check.name).join(", ")
  const running = details.checks?.some(check => check.state === "pending")
  switch (details.mergeState) {
    case "draft": return { value: "Draft", detail: `Mark ready on ${host} to merge`, tone: "muted", canMerge: false }
    case "checking": return { value: "Checking", detail: `${host} is working out whether it can merge`, tone: "warning", canMerge: false }
    case "conflicts": return blocked(`Conflicts with ${details.baseBranch}`)
    case "behind": return blocked(`Behind ${details.baseBranch}`)
    case "blocked": {
      const changes = details.reviews?.filter(review => review.state === "changes_requested").map(review => review.author).join(", ")
      return blocked(changes ? `${changes} requested changes` : failed ? `${failed} failed`
        : running ? "Checks are still running" : `${host}’s branch rules aren’t met, often a missing approval`)
    }
  }
  const canMerge = details.access === "write" && Boolean(details.mergeMethods?.length)
  if (!details.mergeMethods && details.access === "write") {
    return { value: "Can’t merge yet", detail: "Couldn’t load merge settings", tone: "muted", canMerge }
  }
  if (!details.mergeMethods?.length && details.access === "write") return blocked("No merge method allowed")
  if (details.mergeState === "unstable") {
    return { value: "Can merge", detail: failed ? `${failed} failed (optional)` : "Optional checks running", tone: "warning", canMerge }
  }
  return { value: "Ready to merge", detail: `${host}’s merge rules are met`, tone: "success", canMerge }
}

const names = (items: { name: string }[], max = 3) =>
  items.slice(0, max).map(item => item.name).join(", ") + (items.length > max ? ` and ${items.length - max} more` : "")

export function botsFact(bots: PullRequestDetails["bots"], host = "GitHub"): Fact {
  if (!bots) return { value: "Unavailable", detail: `${host} didn’t return them`, tone: "muted" }
  if (!bots.length) return { value: "None", detail: "No bot has reviewed this", tone: "muted" }
  const findings = bots.filter(bot => bot.state === "findings")
  if (findings.length) return { value: "Found issues", detail: names(findings), tone: "danger" }
  const waiting = bots.filter(bot => bot.state !== "passed")
  if (waiting.length) return { value: "Waiting", detail: names(waiting), tone: "warning" }
  return { value: "Passed", detail: names(bots), tone: "success" }
}

export const botStates: Record<PullRequestBotReview["state"], string> = {
  passed: "Passed", findings: "Found issues", running: "Reviewing", outdated: "Outdated",
}

/**
 * The footer's status: is this ready for a person to review? It never changes whether Merge is offered.
 * GitHub's rules decide that, so a check or bot that isn't required can't block it.
 */
export function reviewStatus(details: Parameters<typeof mergeStatus>[0] & Pick<PullRequestDetails, "bots">): ReturnType<typeof mergeStatus> {
  const merge = mergeStatus(details)
  const { checks, bots, reviews } = details
  const status = (value: string, detail: string, tone: Fact["tone"]) => ({ value, detail, tone, canMerge: merge.canMerge })
  // These need the author whatever the checks say.
  if (["draft", "conflicts", "behind"].includes(details.mergeState) || reviews?.some(review => review.state === "changes_requested" && !isBot(review))) return merge
  if (!checks || !bots || !reviews) return status("Status unknown", `${details.provider ?? "GitHub"} didn’t return the checks or reviews. Refresh to try again`, "muted")
  const failed = [...checks.filter(check => check.state === "failed"), ...bots.filter(bot => bot.state === "findings"),
    ...reviews.filter(review => review.state === "changes_requested").map(review => ({ name: review.author }))]
  if (failed.length) return status("Needs work", names(failed), "danger")
  const waiting = [...checks.filter(check => check.state === "pending"), ...bots.filter(bot => bot.state !== "passed")]
  if (waiting.length) return status("In progress", `Waiting on ${names(waiting)}`, "warning")
  if (reviews.some(review => review.state === "approved" && !isBot(review))) return merge
  if (!checks.some(check => check.state === "passed")) return status("In progress", "No checks yet", "warning")
  if (!bots.length) return status("Checks passed", "No review bots yet", "muted")
  const passed = new Intl.ListFormat("en-GB").format(["Checks", ...bots.map(bot => bot.name)])
  return status("Ready for review", `${passed} passed on the latest commit`, "success")
}

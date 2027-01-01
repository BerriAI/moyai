import assert from "node:assert/strict"
import test from "node:test"
import { createRequire } from "node:module"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { GitHubHtml } from "../src/components/Markdown"
import { changeNumber, checksFact, descriptionImages, hostName, filesByFolder, isViewed, mergeStatus, pullRequestUrl, reviewablePullRequests, reviewFact, reviewStatus, shippedThisWeek, shippedVerdict, startOfWeek, trackedPullRequest, viewMark } from "../src/components/pullRequestState"

const { JSDOM } = createRequire(import.meta.url)("jsdom")
const file = (path: string, sha = "1") => ({ path, status: "modified" as const, additions: 1, deletions: 0, sha })

test("counts screenshots in the description, not badges", t => {
  const { window } = new JSDOM()
  Object.assign(globalThis, { DOMParser: window.DOMParser })
  t.after(() => { Reflect.deleteProperty(globalThis, "DOMParser") })
  assert.deepEqual(descriptionImages(`
    <a href="x"><img src="https://private-user-images.githubusercontent.com/1/a.png?jwt=x" alt="Before"></a>
    <img src="https://private-user-images.githubusercontent.com/1/a.png?jwt=x">
    <img src="https://camo.githubusercontent.com/abc" data-canonical-src="https://badges.test/View.svg?v=2">
    <img src="/relative.png">`), [{ src: "https://private-user-images.githubusercontent.com/1/a.png?jwt=x", alt: "Before" }])
})

test("a check that failed, is running or could not be read never shows as passed", () => {
  const check = (state: "passed" | "failed" | "pending" | "skipped", name: string = state) => ({ name, state })
  assert.equal(checksFact(null).value, "Unavailable")
  assert.equal(checksFact([]).value, "None")
  assert.deepEqual(checksFact([check("passed"), check("skipped")]), { value: "Passed", detail: "1 of 1", tone: "success" })
  assert.deepEqual(checksFact([check("passed"), check("pending")]), { value: "Running", detail: "1 of 2 passed", tone: "warning" })
  assert.deepEqual(checksFact([check("pending"), check("failed", "verify")]), { value: "1 failed", detail: "verify", tone: "danger" })
})

test("one request for changes outweighs an approval", () => {
  assert.equal(reviewFact([{ author: "a", state: "approved" }, { author: "b", state: "changes_requested" }]).detail, "b")
  assert.equal(reviewFact([]).value, "None yet")
})

test("GitHub and GitLab pull requests both open in the panel", () => {
  const pr = (repository: string, prNumber: number) => ({ repository, prNumber, branch: "b", status: "open" })
  const pullRequests = [pr("example/project", 7), pr("gitlab.test/group/project", 8)]
  assert.deepEqual(reviewablePullRequests(pullRequests), [{ repository: "example/project", number: 7 }, { repository: "gitlab.test/group/project", number: 8 }])
  assert.deepEqual(trackedPullRequest({ pullRequests }, { repository: "gitlab.test/group/project", url: "https://gitlab.test/group/project/-/merge_requests/8" }),
    { repository: "gitlab.test/group/project", number: 8 })
  assert.equal(pullRequestUrl({ repository: "gitlab.test/group/project", number: 8 }), "https://gitlab.test/group/project/-/merge_requests/8")
  assert.equal(pullRequestUrl({ repository: "example/project", number: 7 }), "https://github.com/example/project/pull/7")
  assert.deepEqual(trackedPullRequest({ pullRequests }, { repository: "Example/Project", url: "https://github.com/Example/Project/pull/7" }),
    { repository: "example/project", number: 7 })
  assert.equal(trackedPullRequest({ pullRequests }, { repository: "example/project", url: "https://github.com/example/project/pull/9" }), undefined)
})

test("a viewed file becomes unviewed when it changes again", () => {
  const viewed = { "a.ts": viewMark(file("a.ts")) }
  assert.equal(isViewed(viewed, file("a.ts")), true)
  assert.equal(isViewed(viewed, file("a.ts", "2")), false)
  assert.equal(isViewed(viewed, { ...file("a.ts"), patch: "@@ -1 +1 @@" }), false)
})

test("groups files under their folder", () => {
  assert.deepEqual(filesByFolder([file("README.md"), file("src/a.ts"), file("src/b.ts")])
    .map(group => [group.folder, group.files.length]), [["", 1], ["src", 2]])
})

test("GitHub HTML renders across blank lines and drops scripts", () => {
  const html = renderToStaticMarkup(createElement(GitHubHtml, {
    html: "<pre><code>one\n\n  two</code></pre><script>alert(1)</script><img src=\"https://x.test/a.png\" onerror=\"alert(1)\"><video src=\"https://x.test/a.mp4\" controls></video>",
  }))
  assert.match(html, /one\n\n {2}two/)
  assert.match(html, /<video src="https:\/\/x.test\/a.mp4"/)
  assert.doesNotMatch(html, /script|onerror|alert/)
})

test("GitHub's verdict decides whether Merge is offered", () => {
  const base = { mergeState: "ready", mergeMethods: ["squash"], access: "write", checks: [], reviews: [], baseBranch: "main" } satisfies Parameters<typeof mergeStatus>[0]
  const failed = [{ name: "lint", state: "failed" as const }]
  assert.equal(mergeStatus(base).canMerge, true)
  assert.deepEqual(mergeStatus({ ...base, mergeState: "unstable", checks: failed }),
    { value: "Can merge", detail: "lint failed (optional)", tone: "warning", canMerge: true })
  assert.equal(mergeStatus({ ...base, mergeState: "blocked", checks: failed }).detail, "lint failed")
  assert.match(mergeStatus({ ...base, mergeState: "blocked" }).detail, /branch rules/)
  assert.deepEqual([mergeStatus({ ...base, mergeMethods: null })].map(({ detail, canMerge }) => [/Couldn’t load/.test(detail), canMerge]), [[true, false]])
  assert.equal(mergeStatus({ ...base, mergeMethods: [] }).canMerge, false)
  for (const change of [{ mergeState: "draft" }, { mergeState: "checking" }, { mergeState: "conflicts" }, { mergeState: "behind" }, { mergeState: "blocked" },
    { access: "read" }, { access: "not_connected" }, { access: "unavailable" }] as const) {
    assert.equal(mergeStatus({ ...base, ...change }).canMerge, false, JSON.stringify(change))
  }
})

test("ready for review needs checks and every bot clean on the latest commit", () => {
  const base = {
    mergeState: "blocked", mergeMethods: ["squash"], access: "write", baseBranch: "main", reviews: [],
    checks: [{ name: "verify", state: "passed" }], bots: [{ name: "Greptile", state: "passed" }, { name: "Bugbot", state: "passed" }],
  } satisfies Parameters<typeof reviewStatus>[0]
  const value = (change: Partial<Parameters<typeof reviewStatus>[0]>) => reviewStatus({ ...base, ...change }).value
  assert.equal(value({}), "Ready for review")
  assert.equal(reviewStatus(base).detail, "Checks, Greptile and Bugbot passed on the latest commit")
  assert.equal(value({ bots: [{ name: "Greptile", state: "findings" }] }), "Needs work")
  assert.equal(value({ checks: [{ name: "verify", state: "failed" }] }), "Needs work")
  assert.equal(value({ bots: [{ name: "Greptile", state: "outdated" }] }), "In progress")
  assert.equal(value({ checks: [{ name: "verify", state: "pending" }] }), "In progress")
  assert.equal(value({ checks: [] }), "In progress")
  assert.equal(value({ bots: [] }), "Checks passed")
  assert.equal(value({ bots: null }), "Status unknown")
  assert.equal(value({ reviews: [{ author: "a", state: "changes_requested" }] }), "Merge blocked")
  assert.equal(value({ mergeState: "ready", reviews: [{ author: "a", state: "approved" }] }), "Ready to merge")
  assert.equal(value({ mergeState: "ready", reviews: [{ author: "helper[bot]", state: "approved" }] }), "Ready for review")
  assert.equal(reviewFact([{ author: "helper[bot]", state: "approved" }]).value, "None yet")
  assert.deepEqual([reviewStatus({ ...base, reviews: [{ author: "helper[bot]", state: "changes_requested" }] })].map(({ value, detail }) => [value, detail]), [["Needs work", "helper[bot]"]])
})

test("a finding informs but does not take Merge away when GitHub allows it", () => {
  const status = reviewStatus({ mergeState: "ready", mergeMethods: ["squash"], access: "write", baseBranch: "main", reviews: [],
    checks: [], bots: [{ name: "Bugbot", state: "findings" }] })
  assert.deepEqual(status, { value: "Needs work", detail: "Bugbot", tone: "danger", canMerge: true })
})

test("a GitLab repository on a single-label host is still GitLab", () => {
  assert.equal(hostName("BerriAI/moyai"), "GitHub")
  assert.equal(hostName("localhost/group/project"), "GitLab")
  assert.equal(changeNumber("localhost/group/project", 4), "!4")
  assert.equal(pullRequestUrl({ repository: "localhost/group/project", number: 4 }), "https://localhost/group/project/-/merge_requests/4")
})

const prs = (...statuses: string[]) => statuses.map((status, index) => ({ repository: "o/r", prNumber: index + 1, branch: `b${index}`, status }))

test("a session reads as shipped only when every pull request merged", () => {
  assert.equal(shippedVerdict([]), undefined)
  assert.equal(shippedVerdict(undefined), undefined)
  assert.deepEqual(shippedVerdict(prs("merged", "merged", "merged")), { shipped: true, merged: 3, total: 3, words: "Shipped · 3 PRs" })
  assert.equal(shippedVerdict(prs("merged"))?.words, "Shipped · 1 PR")
  assert.deepEqual(shippedVerdict(prs("merged", "open", "open")), { shipped: false, merged: 1, total: 3, words: "1 of 3 merged" })
  // Closed without merging, still open (which is where a failing one sits) or a state this build does not know: none is shipped.
  for (const rest of ["closed", "open", "clean", "draft"]) {
    const verdict = shippedVerdict(prs("merged", "merged", rest))
    assert.equal(verdict?.shipped, false, rest)
    assert.equal(verdict?.words, "2 of 3 merged", rest)
  }
  assert.equal(shippedVerdict(prs("closed", "closed"))?.words, "0 of 2 merged")
  assert.equal(shippedVerdict(prs("open"))?.words, "Open")
  assert.equal(shippedVerdict(prs("closed"))?.words, "Closed, not merged")
  assert.equal(shippedVerdict([{ repository: "gitlab.example/g/p", prNumber: 4, branch: "b", status: "merged" }])?.words, "Shipped · 1 MR")
})

test("the weekly total counts each merged pull request once, from this person's sessions started since Monday", () => {
  const now = new Date(2026, 10, 26, 15) // A Thursday.
  const monday = startOfWeek(now)
  assert.deepEqual([monday.getDay(), monday.getHours(), monday.getDate()], [1, 0, 23])
  assert.equal(startOfWeek(monday).getTime(), monday.getTime())
  assert.equal(startOfWeek(new Date(2026, 10, 29, 23)).getTime(), monday.getTime(), "Sunday still belongs to the week that began on Monday")
  const at = (day: number) => new Date(2026, 10, day, 9).toISOString()
  const sessions = [
    { createdAt: at(24), pullRequests: prs("merged", "open", "closed") },
    // A follow-up session on the same pull request adds nothing.
    { createdAt: at(25), pullRequests: prs("merged") },
    { createdAt: at(25), pullRequests: [{ repository: "O/R", prNumber: 9, branch: "b", status: "merged" }] },
    // Started last week, so it is left out even though it merged.
    { createdAt: at(20), pullRequests: [{ repository: "o/r", prNumber: 20, branch: "b", status: "merged" }] },
    // A teammate's shared session is theirs to count.
    { createdAt: at(25), sharedBy: "Olivia Owner", pullRequests: [{ repository: "o/r", prNumber: 30, branch: "b", status: "merged" }] },
    { createdAt: at(25) },
  ]
  assert.equal(shippedThisWeek(sessions, now), 2)
  assert.equal(shippedThisWeek([], now), 0)
})

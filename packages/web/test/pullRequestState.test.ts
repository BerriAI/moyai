import assert from "node:assert/strict"
import test from "node:test"
import { createRequire } from "node:module"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { GitHubHtml } from "../src/components/Markdown"
import { changeNumber, checksFact, descriptionImages, hostName, filesByFolder, isViewed, mergeStatus, pullRequestUrl, reviewablePullRequests, reviewFact, reviewStatus, trackedPullRequest, viewMark } from "../src/components/pullRequestState"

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

test("a pull request's overview does not wait for its description", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/" })
  const cleanup: (() => unknown)[] = [() => window.close()]
  t.after(async () => { for (const close of cleanup.reverse()) await close() })
  const globals = {
    window, document: window.document, Event: window.Event, Element: window.Element, HTMLElement: window.HTMLElement,
    Node: window.Node, MutationObserver: window.MutationObserver, DOMParser: window.DOMParser, IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const { createServer } = await import("vite")
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom" })
  cleanup.push(() => server.close())
  const { Overview } = await server.ssrLoadModule("/components/PullRequestPanel.tsx") as typeof import("../src/components/PullRequestPanel")
  const { act } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const details = {
    provider: "GitHub", noun: "pull request", repository: "acme/widgets", number: 7, url: "https://github.com/acme/widgets/pull/7",
    title: "Bound the retries", bodyHtml: "<h2>Why</h2><p>The export retried forever.</p>", author: "ana", state: "open" as const, draft: false,
    branch: "retries", baseBranch: "main", headSha: "abc", additions: 1, deletions: 0, changedFiles: 1, files: [file("src/export.ts")],
    checks: [], bots: [], reviews: [], mergeState: "ready" as const, mergeMethods: null, access: "read" as const,
  }
  const root = createRoot(window.document.querySelector("#root")!)
  cleanup.push(() => act(async () => root.unmount()))
  await act(async () => root.render(createElement(Overview, { details })))
  const description = window.document.querySelector(".pull-request-description") as HTMLDetailsElement
  assert.equal(description.open, false)
  assert.equal(description.querySelector("summary")?.textContent?.trim(), "Description")
  assert.equal(description.querySelector(".markdown"), null, "the overview is drawn without the collapsed description")
  await act(async () => {
    description.open = true
    description.dispatchEvent(new window.Event("toggle"))
  })
  assert.equal(description.querySelector(".markdown h2")?.textContent, "Why", "opening it draws it at once")
  await act(async () => root.render(createElement(Overview, { details: { ...details, bodyHtml: "" } })))
  assert.equal(description.querySelector("p")?.textContent, "No description.")

  // Left closed, it is drawn in the first quiet moment, so it opens at once and find in page reaches it.
  const later = createRoot(window.document.body.appendChild(window.document.createElement("div")))
  cleanup.push(() => act(async () => later.unmount()))
  await act(async () => later.render(createElement(Overview, { details })))
  const closed = window.document.querySelectorAll(".pull-request-description")[1]
  assert.equal(closed.querySelector(".markdown"), null)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)) })
  assert.equal(closed.querySelector(".markdown h2")?.textContent, "Why")
})

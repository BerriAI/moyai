import assert from "node:assert/strict"
import { execFile, execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createServer, type ServerResponse } from "node:http"
import { once } from "node:events"
import type { AddressInfo, Socket } from "node:net"
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { promisify } from "node:util"
import { trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { GIT_PUSH_MISSING_OBJECTS_GUIDANCE, SESSION_GIT_TIMEOUTS } from "@moyai/shared"
import { createRunnerApp } from "./index.js"
import { parseGitStatus, pushDeniedMessage, pushWorkspaceBranch, rebaseWorkspaceBranch, withIsolatedGitObjects, workspaceFilePatch, workspaceRepositories } from "./session-git.js"

it("reads porcelain branch and worktree status, including detached HEAD", () => {
  assert.deepEqual(parseGitStatus([
    "# branch.oid 123", "# branch.head feature/docs", "# branch.upstream origin/feature/docs",
    "# branch.ab +2 -1", "? file with spaces.ts", "",
  ].join("\0")), { branch: "feature/docs", upstream: "origin/feature/docs", ahead: 2, dirty: true })
  assert.deepEqual(parseGitStatus("# branch.head (detached)\0"),
    { branch: null, upstream: null, ahead: null, dirty: false })
})

it("explains push denials with the cause and sanitized GitHub remote lines", () => {
  assert.equal(pushDeniedMessage("remote: Permission to BerriAI/litellm.git denied to octo.\nfatal: unable to access 'https://x-access-token:ghs_secret@relay/api/internal/git/BerriAI/litellm.git/': The requested URL returned error: 403"),
    "GitHub denied the push: the credential lacks Contents write (push) access to this repository. GitHub said: Permission to BerriAI/litellm.git denied to octo.")
  assert.equal(pushDeniedMessage("fatal: unable to access 'http://relay/': The requested URL returned error: 403"),
    "GitHub denied the push: the push credential was refused (it may lack Contents write access, or this turn's GitHub grant expired).")
  const protectedBranch = pushDeniedMessage("remote: error: GH006: Protected branch update failed for refs/heads/feature.\r\nremote: - Changes must be made through a pull request. See https://docs.github.com/x\n! refs/heads/feature [remote rejected] (protected branch hook declined)")
  assert.match(protectedBranch, /^GitHub denied the push: the branch is protected\. GitHub said: error: GH006: Protected branch update failed for refs\/heads\/feature\. - Changes must be made through a pull request\. See <url>$/)
  const rule = pushDeniedMessage(`remote: error: GH013: Repository rule violations found for refs/heads/feature.\nremote: token ghp_abcdef123 Bearer xyz x-access-token:abc\nremote: ${"a".repeat(400)}`)
  assert.match(rule, /^GitHub denied the push: a repository rule blocked the push\. GitHub said: error: GH013/)
  assert.doesNotMatch(rule, /ghp_|xyz|abc\b/)
  assert.ok(rule.endsWith("...") && rule.length < 400)
})

it("pushes a new commit from a shallow checkout through the isolated object store", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-shallow-git-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim()
  const commit = (cwd: string, subject: string) =>
    git(cwd, "-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", subject)
  git(root, "init", "-b", "main", "origin")
  const origin = join(root, "origin")
  commit(origin, "First commit")
  commit(origin, "Shallow boundary")
  git(root, "clone", "--depth", "1", `file://${origin}`, "checkout")
  const checkout = join(root, "checkout")
  assert.equal(git(checkout, "rev-parse", "--is-shallow-repository"), "true")
  git(checkout, "switch", "-c", "feature/shallow")
  commit(checkout, "Update from a shallow clone")
  const head = git(checkout, "rev-parse", "HEAD")
  await withIsolatedGitObjects(checkout, async (cwd, env) => {
    execFileSync("git", ["push", origin, `${head}:refs/heads/feature/shallow`], { cwd, env, stdio: "pipe" })
  })
  assert.equal(git(origin, "rev-parse", "refs/heads/feature/shallow"), head)
  assert.equal(git(origin, "rev-list", "--count", "refs/heads/feature/shallow"), "3")
})

it("reads an actual checkout and rejects a stale push before contacting GitHub", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-test-git-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = "repositories/example/project"
  const cwd = join(root, path)
  await mkdir(cwd, { recursive: true })
  await symlink(join(root, "repositories/example"), join(root, "repositories/link"))
  const git = (...args: string[]) => execFileSync("git", args, { cwd }).toString().trim()
  git("init", "-b", "main")
  git("remote", "add", "origin", "https://github.com/example/project.git")
  await writeFile(join(cwd, "README.md"), "Hello\n")
  git("add", "README.md")
  git("-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "-m", "Add README")
  git("update-ref", "refs/remotes/origin/main", "HEAD")
  git("switch", "-c", "feature/docs", "--track", "origin/main")
  git("-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "Improve docs", "-m", "Describe the workflow.")
  await writeFile(join(cwd, "notes.txt"), "Not committed\n")
  const expected = {
    path, repository: "example/project", branch: "feature/docs", upstream: "origin/main", ahead: 1, dirty: true,
    lastCommit: { id: git("rev-parse", "HEAD"), subject: "Improve docs", body: "Describe the workflow." },
  }
  assert.deepEqual(await workspaceRepositories(root), { repositories: [expected], truncated: false })
  const relay = { url: "https://moyai.example/api/internal/git/example/project.git", capability: "unused" }
  await assert.rejects(pushWorkspaceBranch(root, {
    sessionId: "session", writerEpoch: 1, path, repository: "example/project", branch: "feature/docs",
    commit: git("rev-parse", "HEAD~"), relay,
  }), /The checkout changed/)
  await assert.rejects(pushWorkspaceBranch(root, {
    sessionId: "session", writerEpoch: 1, path, repository: "example/project", branch: "feature/docs",
    commit: git("rev-parse", "HEAD~"), relay,
  }), { reason: "checkout_changed", checkoutMismatch: "head" })
  const checkout = { sessionId: "session", writerEpoch: 1, repository: expected.repository, branch: expected.branch,
    commit: expected.lastCommit.id, relay }
  await assert.rejects(pushWorkspaceBranch(root, { ...checkout, path: "missing" }), { checkoutMismatch: "path" })
  await assert.rejects(pushWorkspaceBranch(root, { ...checkout, path, branch: "feature/other" }), { checkoutMismatch: "branch" })
  await assert.rejects(pushWorkspaceBranch(root, { ...checkout, path, repository: "example/other" }), { checkoutMismatch: "repository" })
  await symlink(tmpdir(), join(root, "outside"))
  for (const invalidPath of ["../project", "/repositories/example/project", "repositories/link/project",
    "outside", "repositories/../repositories/example/project", "%2e%2e/project", "repositories\\example\\project"]) {
    assert.deepEqual(await workspaceRepositories(root, invalidPath), { repositories: [], truncated: false })
    await assert.rejects(pushWorkspaceBranch(root, { ...checkout, path: invalidPath }),
      { message: /The checkout changed/, reason: "checkout_changed", checkoutMismatch: "path" })
  }
  git("remote", "set-url", "origin", "https://GITHUB.COM/Example/Project")
  await assert.rejects(pushWorkspaceBranch(root, { ...checkout, path, relay: { ...relay, url: "https://moyai.example" } }),
    { message: "Invalid Git relay.", statusCode: 409 })
  git("remote", "set-url", "origin", "https://github.com/example/project.git")
  await mkdir(join(root, "repositories/aaa"), { recursive: true })
  await Promise.all(Array.from({ length: 160 }, (_, i) => mkdir(join(root, "repositories/aaa", String(i)))))
  assert.deepEqual(await workspaceRepositories(root), { repositories: [], truncated: true })
  assert.deepEqual(await workspaceRepositories(root, path), { repositories: [expected], truncated: false })
  git("remote", "set-url", "origin", "https://example.com/example/project.git")
  assert.deepEqual(await workspaceRepositories(root, path), { repositories: [], truncated: false })
  await assert.rejects(pushWorkspaceBranch(root, { ...checkout, path }), { reason: "checkout_changed", checkoutMismatch: "unresolved" })
  // Another Git host counts once the server lists the repository in the workspace catalog.
  await mkdir(join(root, ".moyai"), { recursive: true })
  await writeFile(join(root, ".moyai/repositories.json"), JSON.stringify({
    repositories: [{ fullName: "example.com/group/sub/project", defaultBranch: "main" }],
  }))
  for (const remote of ["https://example.com/group/sub/project.git", "git@example.com:group/sub/project.git", "ssh://git@example.com/group/sub/project"]) {
    git("remote", "set-url", "origin", remote)
    assert.equal((await workspaceRepositories(root, path)).repositories[0]?.repository, "example.com/group/sub/project", remote)
  }
  for (const remote of ["https://example.com/group/sub/other.git", "https://other.example.com/group/sub/project.git"]) {
    git("remote", "set-url", "origin", remote)
    assert.deepEqual(await workspaceRepositories(root, path), { repositories: [], truncated: false }, remote)
  }
})

it("reports a non-fast-forward git push as a distinct conflict", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-git-conflict-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, "checkout")
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim()
  await mkdir(cwd)
  git("init", "-b", "feature/docs")
  git("remote", "add", "origin", "https://github.com/example/project.git")
  git("-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "Update docs")
  await symlink(execFileSync("which", ["git"]).toString().trim(), join(root, "real-git"))
  await writeFile(join(root, "git"), `#!/bin/sh
case " $* " in
  *" push --porcelain "*) printf '%s\\n' '! [rejected] (fetch first)' >&2; exit 1 ;;
esac
exec "$(dirname "$0")/real-git" "$@"
`, { mode: 0o700 })
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    const { pushWorkspaceBranch } = await import(${JSON.stringify(new URL("./session-git.ts", import.meta.url).href)})
    try {
      await pushWorkspaceBranch(process.argv[1], {
        sessionId: "session", writerEpoch: 1, path: "checkout", repository: "example/project",
        branch: "feature/docs", commit: process.argv[2],
        relay: { url: "https://moyai.example.test/api/internal/git/example/project.git", capability: "<TEST_CAPABILITY>" },
      })
    } catch (error) {
      console.log(JSON.stringify({ statusCode: error.statusCode, reason: error.reason }))
    }
  `, root, git("rev-parse", "HEAD")], { env: { ...process.env, PATH: `${root}:${process.env.PATH}` } })
  assert.deepEqual(JSON.parse(stdout), { statusCode: 409, reason: "non_fast_forward" })
})

it("correlates a rejected Git HTTP push without recording response content", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  const root = await mkdtemp(join(tmpdir(), "moyai-git-relay-failure-"))
  let traceparent: string | undefined
  let rejectDiscovery = true
  const methods: string[] = []
  const relay = createServer((request, response) => {
    methods.push(request.method!)
    traceparent = request.headers.traceparent as string | undefined
    if (!rejectDiscovery && request.method === "GET") {
      const packet = (line: string) => (Buffer.byteLength(line) + 4).toString(16).padStart(4, "0") + line
      response.writeHead(200, { "content-type": "application/x-git-receive-pack-advertisement" })
        .end(packet("# service=git-receive-pack\n") + "0000"
          + packet(`${"0".repeat(40)} capabilities^{}\0report-status\n`) + "0000")
      return
    }
    request.resume()
    response.writeHead(413).end("private response body")
  })
  t.after(async () => {
    await new Promise<void>(resolve => relay.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
    await provider.shutdown()
    trace.disable()
  })
  await new Promise<void>(resolve => relay.listen(0, "127.0.0.1", resolve))
  const { port } = relay.address() as { port: number }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim()
  git("init", "-b", "feature")
  git("remote", "add", "origin", "https://github.com/example/project403.git")
  git("-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "Update docs")
  const push = () => trace.getTracer("test").startActiveSpan("POST /git/push", async span => {
    try {
      await assert.rejects(pushWorkspaceBranch(root, {
        sessionId: "session", writerEpoch: 1, path: ".", repository: "example/project403",
        branch: "feature", commit: git("rev-parse", "HEAD"),
        relay: { url: `http://127.0.0.1:${port}/api/internal/git/example/project403.git`, capability: "<TEST_CAPABILITY>" },
      }), { statusCode: 413, reason: "request_body_limit", message: /too large.*64 MiB.*rebase.*patch/ })
      const { traceId, spanId } = span.spanContext()
      assert.equal(traceparent, `00-${traceId}-${spanId}-01`)
    } finally {
      span.end()
    }
  })
  await push()
  rejectDiscovery = false
  await push()
  // The second push also makes one failed negotiation request, which must not replace the push's own error.
  assert.deepEqual(methods, ["GET", "GET", "GET", "POST"])
  for (const span of exporter.getFinishedSpans()) {
    assert.deepEqual(span.attributes, {
      "moyai.git.push.relay_status": 413,
      "moyai.git.push.error_class": "request_body_limit",
    })
    assert.deepEqual(span.events, [])
  }
})

/** Serves the bare repositories under root over smart HTTP, unless intercept answers the request itself. */
function gitBackendRelay(root: string, prefix: string, intercept: (url: URL, body: Buffer, response: ServerResponse) => boolean = () => false) {
  return createServer((request, response) => {
    const url = new URL(request.url!, "http://relay")
    const chunks: Buffer[] = []
    request.on("data", chunk => chunks.push(chunk)).on("end", () => {
      const body = Buffer.concat(chunks)
      if (intercept(url, body, response)) return
      const backend = spawn("git", ["http-backend"], { env: {
        PATH: process.env.PATH, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", REQUEST_METHOD: request.method,
        PATH_INFO: url.pathname.slice(prefix.length), QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers["content-type"] ?? "", CONTENT_LENGTH: String(body.length),
        HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "", GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
      }, stdio: ["pipe", "pipe", "ignore"] })
      const output: Buffer[] = []
      backend.stdout.on("data", chunk => output.push(chunk))
      backend.on("close", () => {
        const result = Buffer.concat(output)
        const split = result.indexOf("\r\n\r\n")
        const type = /^content-type: (.+)$/im.exec(result.toString("latin1", 0, split))?.[1]?.trim()
        response.writeHead(200, { "content-type": type }).end(result.subarray(split + 4))
      })
      backend.stdin.on("error", () => {}).end(body)
    })
  })
}

it("pushes only new objects after the remote moves past a shallow checkout's base", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-git-negotiate-"))
  const git = (cwd: string, ...args: string[]) => execFileSync("git", [
    "-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", ...args,
  ], { cwd, stdio: "pipe" }).toString().trim()
  const origin = join(root, "example/project.git")
  await mkdir(origin, { recursive: true })
  git(origin, "init", "--bare", "-b", "main")
  git(origin, "config", "http.receivepack", "true")
  git(root, "clone", origin, "seed")
  const seed = join(root, "seed")
  const treeBytes = 2 * 1024 * 1024
  await writeFile(join(seed, "large.bin"), randomBytes(treeBytes))
  git(seed, "add", ".")
  git(seed, "commit", "-m", "Base")
  git(seed, "push", "origin", "HEAD:main")
  git(root, "clone", "--depth", "1", `file://${origin}`, "checkout")
  const checkout = join(root, "checkout")
  git(checkout, "remote", "set-url", "origin", "https://github.com/example/project.git")
  git(seed, "commit", "--allow-empty", "-m", "Main moved")
  git(seed, "push", "origin", "HEAD:main")

  let pushedBytes = 0
  let denyReads = false
  const prefix = "/api/internal/git"
  const relay = gitBackendRelay(root, prefix, (url, body, response) => {
    if (denyReads && (url.pathname.endsWith("/git-upload-pack") || url.search.includes("git-upload-pack"))) {
      response.writeHead(403).end()
      return true
    }
    if (url.pathname.endsWith("/git-receive-pack")) {
      pushedBytes += body.length
      if (body.length > treeBytes / 2) {
        response.writeHead(413).end()
        return true
      }
    }
    return false
  })
  t.after(async () => {
    await new Promise<void>(resolve => relay.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  })
  await new Promise<void>(resolve => relay.listen(0, "127.0.0.1", resolve))
  const { port } = relay.address() as AddressInfo
  const push = async (branch: string) => {
    git(checkout, "switch", "-c", branch)
    await writeFile(join(checkout, "one-line.txt"), `${branch}\n`)
    git(checkout, "add", ".")
    git(checkout, "commit", "-m", "One line")
    const commit = git(checkout, "rev-parse", "HEAD")
    pushedBytes = 0
    await pushWorkspaceBranch(root, {
      sessionId: "session", writerEpoch: 1, path: "checkout", repository: "example/project", branch, commit,
      relay: { url: `http://127.0.0.1:${port}${prefix}/example/project.git`, capability: "<TEST_CAPABILITY>" },
    })
    assert.equal(git(origin, "rev-parse", `refs/heads/${branch}`), commit)
  }
  await push("feature")
  assert.ok(pushedBytes < 10_000, `pushed ${pushedBytes} bytes`)

  // Without negotiation the push still runs, and its own 413 is reported rather than the negotiation's 403.
  git(origin, "update-ref", "-d", "refs/heads/feature")
  denyReads = true
  await assert.rejects(push("fallback"), { statusCode: 413, reason: "request_body_limit" })
  assert.ok(pushedBytes > treeBytes)
  denyReads = false

  // The remote's own reason reaches the caller, without the relay's address or credential.
  const refuse = (message: string) => writeFile(join(origin, "hooks/pre-receive"),
    `#!/bin/sh\nprintf '\\033[31m%s\\033[0m\\n' '${message}' >&2\nexit 1\n`, { mode: 0o755 })
  const rejection = async (branch: string) => {
    const error = await push(branch).then(() => assert.fail("expected a rejected push"), (error: Error & { statusCode: number }) => error)
    assert.doesNotMatch(error.message, /127\.0\.0\.1|TEST_CAPABILITY|\u001b/)
    return error
  }
  await mkdir(join(origin, "hooks"), { recursive: true })
  await refuse("GH001: Large files detected.")
  const large = await rejection("large-file")
  assert.equal(large.statusCode, 502)
  assert.match(large.message, /^Could not push the branch to GitHub\. Git said:\nremote: GH001: Large files detected\./)
  assert.match(large.message, /pre-receive hook declined/)
  await refuse("GH013: Repository rule violations found: <TEST_CAPABILITY>")
  const denied = await rejection("rule")
  assert.equal(denied.statusCode, 403)
  assert.match(denied.message, /GH013: Repository rule violations found: \[redacted\]/)
})

it("fetches the objects a partial clone never downloaded, or says they are missing", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  const root = await mkdtemp(join(tmpdir(), "moyai-git-partial-"))
  const git = (cwd: string, ...args: string[]) => execFileSync("git", [
    "-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", ...args,
  ], { cwd, stdio: "pipe" }).toString().trim()
  const origin = join(root, "example/project.git")
  await mkdir(origin, { recursive: true })
  git(origin, "init", "--bare", "-b", "main")
  for (const key of ["http.receivepack", "uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"]) git(origin, "config", key, "true")
  git(root, "clone", origin, "seed")
  const seed = join(root, "seed")
  for (const version of ["one", "two", "three"]) {
    await writeFile(join(seed, "file.txt"), `${version}\n`)
    git(seed, "add", ".")
    git(seed, "commit", "-m", version)
  }
  git(seed, "push", "origin", "HEAD:main")
  const oldBlob = git(seed, "rev-parse", "HEAD~2:file.txt")

  let denyReads = false
  let dropPush = false
  const requests: string[] = []
  const prefix = "/api/internal/git"
  const sockets = new Set<Socket>()
  const relay = gitBackendRelay(root, prefix, (url, _body, response) => {
    requests.push(`${response.req.method} ${url.pathname.split("/").at(-1)}`)
    const read = url.pathname.endsWith("/git-upload-pack") || url.search.includes("git-upload-pack")
    if (denyReads && read) response.writeHead(403).end()
    else if (dropPush && url.pathname.endsWith("/git-receive-pack")) response.socket!.destroy()
    else return false
    return true
  }).on("connection", socket => sockets.add(socket))
  t.after(async () => {
    sockets.forEach(socket => socket.destroy())
    await new Promise<void>(resolve => relay.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
    await provider.shutdown()
    trace.disable()
  })
  await new Promise<void>(resolve => relay.listen(0, "127.0.0.1", resolve))
  const { port } = relay.address() as AddressInfo
  const url = `http://127.0.0.1:${port}${prefix}/example/project.git`
  // The relay runs in this process, so the clone that reads through it cannot block the event loop.
  await promisify(execFile)("git", ["clone", "--filter=blob:none", "--no-checkout", url, "checkout"], { cwd: root })
  const checkout = join(root, "checkout")
  git(checkout, "remote", "set-url", "origin", "https://github.com/example/project.git")
  // Only the tip's blob was downloaded. A commit that brings an older blob back refers to an object the clone lacks.
  const missing = () => git(checkout, "rev-list", "--objects", "--missing=print", "HEAD", "--not", "origin/main")
    .split("\n").filter(line => line.startsWith("?"))
  const reuseOldBlob = (branch: string) => {
    const tree = execFileSync("git", ["mktree", "--missing"], { cwd: checkout, stdio: "pipe",
      input: `${git(checkout, "ls-tree", "origin/main")}\n100644 blob ${oldBlob}\t${branch}.txt\n` }).toString().trim()
    const commit = git(checkout, "commit-tree", tree, "-p", "origin/main", "-m", "Bring an old version back")
    git(checkout, "update-ref", `refs/heads/${branch}`, commit)
    git(checkout, "symbolic-ref", "HEAD", `refs/heads/${branch}`)
    assert.deepEqual(missing(), [`?${oldBlob}`])
    return commit
  }
  const push = (branch: string, commit: string, readCapability?: string) => trace.getTracer("test").startActiveSpan(branch, async span => {
    requests.length = 0
    try {
      await pushWorkspaceBranch(root, {
        sessionId: "session", writerEpoch: 1, path: "checkout", repository: "example/project", branch, commit,
        relay: { url, capability: "<TEST_CAPABILITY>" }, readCapability,
      })
    } finally {
      span.end()
    }
  })
  const errorClass = (branch: string) =>
    exporter.getFinishedSpans().find(span => span.name === branch)?.attributes["moyai.git.push.error_class"]
  const missingObjects = { statusCode: 422, reason: "missing_objects", message: GIT_PUSH_MISSING_OBJECTS_GUIDANCE }

  const fetched = reuseOldBlob("fetched")
  await push("fetched", fetched, "<TEST_READ_CAPABILITY>")
  assert.equal(git(origin, "rev-parse", "refs/heads/fetched"), fetched)
  assert.equal(errorClass("fetched"), undefined)
  // The object went to the throwaway repository, not into the agent's checkout.
  assert.deepEqual(missing(), [`?${oldBlob}`])

  // Without a way to read from the remote, the push says what is missing instead of looking like a network failure.
  const unreadable = reuseOldBlob("unreadable")
  await assert.rejects(push("unreadable", unreadable), missingObjects)
  assert.equal(errorClass("unreadable"), "missing_objects")
  assert.ok(!requests.includes("POST git-receive-pack"), requests.join())
  denyReads = true
  const denied = reuseOldBlob("denied")
  await assert.rejects(push("denied", denied, "<TEST_READ_CAPABILITY>"), missingObjects)
  assert.equal(errorClass("denied"), "missing_objects")
  denyReads = false

  // The command the error gives fetches the objects in the checkout, after which the same push goes through.
  git(checkout, "remote", "set-url", "origin", url)
  await promisify(execFile)("sh", ["-c", /`(git rev-list [^`]+)`/.exec(GIT_PUSH_MISSING_OBJECTS_GUIDANCE)![1]], { cwd: checkout })
  git(checkout, "remote", "set-url", "origin", "https://github.com/example/project.git")
  assert.deepEqual(missing(), [])
  await push("denied", denied)
  assert.equal(git(origin, "rev-parse", "refs/heads/denied"), denied)

  // A connection that drops while the pack is being sent is still a transport failure.
  dropPush = true
  git(checkout, "update-ref", "refs/heads/dropped", "origin/main")
  git(checkout, "symbolic-ref", "HEAD", "refs/heads/dropped")
  const dropped = git(checkout, "commit-tree", "origin/main^{tree}", "-p", "origin/main", "-m", "Complete commit")
  git(checkout, "update-ref", "refs/heads/dropped", dropped)
  await assert.rejects(push("dropped", dropped, "<TEST_READ_CAPABILITY>"), { statusCode: 502, reason: "git_failed" })
  assert.equal(errorClass("dropped"), "relay_transport")
  assert.ok(requests.includes("POST git-receive-pack"), requests.join())
})

it("labels checkouts with default branches from the workspace repository catalog", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-git-catalog-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const checkout = async (path: string, repository: string, branch: string) => {
    const cwd = join(root, path)
    await mkdir(cwd, { recursive: true })
    const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim()
    git("init", "-b", branch)
    git("remote", "add", "origin", `https://github.com/${repository}.git`)
    git("-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "Update docs")
    return { path, repository, branch, dirty: false, ahead: null, upstream: null,
      lastCommit: { id: git("rev-parse", "HEAD"), subject: "Update docs", body: "" } }
  }
  const other = await checkout("repositories/example/other", "example/other", "main")
  const project = await checkout("repositories/example/project", "example/project", "develop")
  await mkdir(join(root, ".moyai"))
  await writeFile(join(root, ".moyai", "repositories.json"), JSON.stringify({
    organization: "Example",
    repositories: [
      { id: "1", fullName: "Example/Project", defaultBranch: "develop", archived: false },
      { fullName: "not a repository name", defaultBranch: "main" },
      { fullName: "example/other" },
      "junk",
    ],
  }))
  assert.deepEqual(await workspaceRepositories(root), {
    repositories: [other, { ...project, defaultBranch: "develop" }], truncated: false,
  })
  assert.deepEqual(await workspaceRepositories(root, project.path), {
    repositories: [{ ...project, defaultBranch: "develop" }], truncated: false,
  })
  assert.deepEqual(await workspaceRepositories(root, other.path), { repositories: [other], truncated: false })
})

it("keeps a scoped Git read on its checked directory if the checkout name is replaced", { skip: process.platform !== "linux" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-git-pinned-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, "checkout")
  await mkdir(cwd)
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim()
  git("init", "-b", "feature/docs")
  git("remote", "add", "origin", "https://github.com/example/project.git")
  git("-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "Update docs")
  const id = git("rev-parse", "HEAD")
  await symlink(execFileSync("which", ["git"]).toString().trim(), join(root, "real-git"))
  await writeFile(join(root, "git"), `#!/bin/sh
set -eu
dir="$(dirname "$0")"
case " $* " in
  *" config "*) mv "$dir/checkout" "$dir/original"; mkdir "$dir/checkout" ;;
esac
exec "$dir/real-git" "$@"
`, { mode: 0o700 })
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    const { workspaceRepositories } = await import(${JSON.stringify(new URL("./session-git.ts", import.meta.url).href)})
    console.log(JSON.stringify(await workspaceRepositories(process.argv[1], "checkout")))
  `, root], { env: { ...process.env, PATH: `${root}:${process.env.PATH}` } })
  assert.deepEqual(JSON.parse(stdout), { truncated: false, repositories: [{
    path: "checkout", repository: "example/project", branch: "feature/docs", dirty: false, ahead: null, upstream: null,
    lastCommit: { id, subject: "Update docs", body: "" },
  }] })
})

it("allows both checkout inspection and isolated Git setup before the runner push deadline", () => {
  const { scanMs, commandMs, pushMs, pushRequestMs } = SESSION_GIT_TIMEOUTS
  assert.ok(pushRequestMs > scanMs + 2 * commandMs + pushMs)
})

it("returns a retryable error without Git diagnostics when a selected checkout cannot be inspected", async t => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-git-status-"))
  const app = createRunnerApp({ workspaceDir })
  t.after(async () => {
    await app.close()
    await rm(workspaceDir, { recursive: true, force: true })
  })
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workspaceDir, stdio: "pipe" })
  git("init", "-b", "main")
  git("remote", "add", "origin", "https://github.com/example/project.git")
  await writeFile(join(workspaceDir, ".git", "index"), "invalid git index")

  const query = "/git?sessionId=session&writerEpoch=1"
  const checkpoint = await app.inject({ method: "POST", url: "/checkpoint", payload: {
    sessionId: "session", writerEpoch: 1, uploadUrl: "http://127.0.0.1:1/checkpoint",
  } })
  assert.notEqual(checkpoint.statusCode, 200)
  const scan = await app.inject(query)
  assert.equal(scan.statusCode, 200)
  assert.deepEqual(scan.json(), { repositories: [], truncated: true })
  const checkout = await app.inject(query + "&path=.")
  assert.equal(checkout.statusCode, 503)
  assert.deepEqual(checkout.json(), { error: "Couldn't read the checkout's Git status; try again." })
})

it("keeps a usable selected checkout when optional upstream discovery exhausts the deadline", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-git-upstream-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, "checkout")
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim()
  await mkdir(cwd)
  git("init", "-b", "feature/docs")
  git("remote", "add", "origin", "https://github.com/example/project.git")
  git("-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "Update docs")
  const realGit = execFileSync("which", ["git"]).toString().trim()
  await symlink(realGit, join(root, "real-git"))
  const shim = join(root, "git")
  await writeFile(shim, `#!/bin/sh
case " $* " in
  *" symbolic-ref "*) sleep 4; printf 'origin/main\\n' ;;
  *" rev-list "*) exec sleep 5 ;;
  *) exec "$(dirname "$0")/real-git" "$@" ;;
esac
`, { mode: 0o700 })
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    const { workspaceRepositories } = await import(${JSON.stringify(new URL("./session-git.ts", import.meta.url).href)})
    console.log(JSON.stringify(await workspaceRepositories(process.argv[1], ".")))
  `, cwd], { env: { ...process.env, PATH: `${root}:${process.env.PATH}` } })
  assert.deepEqual(JSON.parse(stdout), { truncated: false, repositories: [{
    path: ".", repository: "example/project", branch: "feature/docs", dirty: false, ahead: null, upstream: null,
    lastCommit: { id: git("rev-parse", "HEAD"), subject: "Update docs", body: "" },
  }] })
})

it("downloads a session file patch byte-exact past the 8 KiB transcript preview, bound to the writer epoch", async t => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-git-patch-"))
  const app = createRunnerApp({ workspaceDir })
  t.after(async () => {
    await app.close()
    await rm(workspaceDir, { recursive: true, force: true })
  })
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workspaceDir, stdio: "pipe", env })
  git("init", "-b", "main")
  git("remote", "add", "origin", "https://github.com/example/project.git")
  await mkdir(join(workspaceDir, "src"))
  await writeFile(join(workspaceDir, "src", "notes.txt"), "start\n")
  await writeFile(join(workspaceDir, "src", "stable.txt"), "unchanged\n")
  git("add", "src/notes.txt", "src/stable.txt")
  git("-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "-m", "Add notes")
  // Latin-1 bytes are invalid UTF-8, so any text-decoding hop would corrupt the patch.
  const edited = Buffer.from(Array.from({ length: 400 }, (_, i) => `line ${i} caf\xe9 ${"x".repeat(24)}\n`).join(""), "latin1")
  await writeFile(join(workspaceDir, "src", "notes.txt"), edited)
  const diffFlags = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"]
  const expected = git("diff", ...diffFlags, "HEAD", "--", "src/notes.txt")
  assert.ok(expected.byteLength > 8192, `expected a patch above the preview size, got ${expected.byteLength} bytes`)

  const bind = await app.inject({ method: "POST", url: "/checkpoint", payload: {
    sessionId: "session", writerEpoch: 1, uploadUrl: "http://127.0.0.1:1/checkpoint",
  } })
  assert.notEqual(bind.statusCode, 200)
  const url = (params: Record<string, string> = {}) => "/git/patch?" + new URLSearchParams({
    sessionId: "session", writerEpoch: "1", path: ".", file: "src/notes.txt", ...params,
  })
  const ok = await app.inject(url())
  assert.equal(ok.statusCode, 200, ok.body)
  assert.deepEqual(Buffer.from((ok.json() as { patch: string }).patch, "base64"), expected)

  assert.equal((await app.inject(url({ writerEpoch: "2" }))).statusCode, 409)
  for (const file of ["../escape.txt", "/etc/passwd", "src\\notes.txt", "src/../src/notes.txt", ".", ""]) {
    assert.equal((await app.inject(url({ file }))).statusCode, 400, `file ${JSON.stringify(file)}`)
  }
  assert.equal((await app.inject(url({ path: ".." }))).statusCode, 409)
  assert.equal((await app.inject(url({ file: "src" }))).statusCode, 404)

  const empty = await app.inject(url({ file: "src/stable.txt" }))
  assert.equal(empty.statusCode, 404, empty.body)
  assert.match((empty.json() as { error: string }).error, /no changes/i)

  await writeFile(join(workspaceDir, "src", "new.txt"), "created by the session\n")
  let fromNothing: Buffer | undefined
  try {
    execFileSync("git", ["diff", ...diffFlags, "--no-index", "--", "/dev/null", "src/new.txt"], { cwd: workspaceDir, stdio: "pipe", env })
  } catch (error) {
    fromNothing = (error as { stdout?: Buffer }).stdout
  }
  assert.ok(fromNothing?.byteLength)
  const untracked = await app.inject(url({ file: "src/new.txt" }))
  assert.equal(untracked.statusCode, 200, untracked.body)
  assert.deepEqual(Buffer.from((untracked.json() as { patch: string }).patch, "base64"), fromNothing)

  await writeFile(join(workspaceDir, "src", "notes.txt"), "huge ".repeat(260_000))
  const oversize = await app.inject(url())
  assert.equal(oversize.statusCode, 413, oversize.body)
  assert.match((oversize.json() as { error: string }).error, /1 MiB/)
})

it("downloads applicable patches for tracked and untracked binary files", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-git-binary-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" })
  git("init", "-b", "main")
  git("remote", "add", "origin", "https://github.com/example/project.git")
  await writeFile(join(root, "tracked.bin"), Buffer.from([0, 1, 2]))
  git("add", "tracked.bin")
  git("-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "-m", "Add binary file")
  const contents = new Map([
    ["tracked.bin", Buffer.from([0, 3, 4])],
    ["untracked.bin", Buffer.from([0, 5, 6])],
  ])
  for (const [file, bytes] of contents) await writeFile(join(root, file), bytes)
  const patches = await Promise.all([...contents.keys()].map(file => workspaceFilePatch(root, ".", file)))
  git("restore", "tracked.bin")
  await rm(join(root, "untracked.bin"))
  execFileSync("git", ["apply", "-"], { cwd: root, input: Buffer.concat(patches), stdio: "pipe" })
  for (const [file, bytes] of contents) assert.deepEqual(await readFile(join(root, file)), bytes)
})

it("downloads a staged file patch from a checkout that has no commits yet", async t => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-git-unborn-"))
  const app = createRunnerApp({ workspaceDir })
  t.after(async () => {
    await app.close()
    await rm(workspaceDir, { recursive: true, force: true })
  })
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workspaceDir, stdio: "pipe", env })
  git("init", "-b", "main")
  git("remote", "add", "origin", "https://github.com/example/project.git")
  await writeFile(join(workspaceDir, "staged.txt"), "first file\n")
  git("add", "staged.txt")
  const emptyTree = git("hash-object", "-t", "tree", "/dev/null").toString().trim()
  const expected = git("diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", emptyTree, "--", "staged.txt")
  assert.ok(expected.byteLength)
  const bind = await app.inject({ method: "POST", url: "/checkpoint", payload: {
    sessionId: "session", writerEpoch: 1, uploadUrl: "http://127.0.0.1:1/checkpoint",
  } })
  assert.notEqual(bind.statusCode, 200)
  const response = await app.inject("/git/patch?" + new URLSearchParams({
    sessionId: "session", writerEpoch: "1", path: ".", file: "staged.txt",
  }))
  assert.equal(response.statusCode, 200, response.body)
  assert.deepEqual(Buffer.from((response.json() as { patch: string }).patch, "base64"), expected)
})

it("rejects a patch if a restore completed during the read at the same writer epoch", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-git-patch-restore-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, "checkout")
  await mkdir(cwd)
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" })
  git("init", "-b", "main")
  git("remote", "add", "origin", "https://github.com/example/project.git")
  await writeFile(join(cwd, "notes.txt"), "base\n")
  git("add", "notes.txt")
  git("-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "-m", "Add notes")
  await writeFile(join(cwd, "notes.txt"), "restored\n")
  await symlink(execFileSync("which", ["git"]).toString().trim(), join(root, "real-git"))
  await writeFile(join(root, "git"), `#!/bin/sh
set -eu
dir="$(dirname "$0")"
case " $* " in
  *" diff --no-ext-diff --no-textconv "*)
    if [ ! -e "$dir/release-diff" ]; then
      "$dir/real-git" "$@"
      touch "$dir/diff-ready"
      while [ ! -e "$dir/release-diff" ]; do sleep 0.01; done
      exit 0
    fi
    ;;
esac
exec "$dir/real-git" "$@"
`, { mode: 0o700 })
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict"
    import { readFile, writeFile } from "node:fs/promises"
    import { existsSync } from "node:fs"
    import { join } from "node:path"
    import { setTimeout as delay } from "node:timers/promises"
    import { pathToFileURL } from "node:url"
    const { createRunnerApp } = await import(${JSON.stringify(new URL("./index.ts", import.meta.url).href)})
    const root = process.argv[1], workspaceDir = join(root, "checkout")
    const app = createRunnerApp({ workspaceDir })
    const url = pathToFileURL(join(root, "checkpoint.tar.gz")).href
    const binding = { sessionId: "session", writerEpoch: 1 }
    const patchUrl = "/git/patch?sessionId=session&writerEpoch=1&path=.&file=notes.txt"
    try {
      const saved = await app.inject({ method: "POST", url: "/checkpoint", payload: { ...binding, uploadUrl: url } })
      assert.equal(saved.statusCode, 200, saved.body)
      await writeFile(join(workspaceDir, "notes.txt"), "before restore\\n")
      const pending = app.inject(patchUrl).then(response => response)
      try {
        const deadline = Date.now() + 3000
        while (!existsSync(join(root, "diff-ready")) && Date.now() < deadline) await delay(10)
        assert.ok(existsSync(join(root, "diff-ready")), "patch diff reached the barrier")
        const restored = await app.inject({ method: "POST", url: "/restore", payload: { ...binding, downloadUrl: url } })
        assert.equal(restored.statusCode, 200, restored.body)
        assert.equal(await readFile(join(workspaceDir, "notes.txt"), "utf8"), "restored\\n")
      } finally {
        await writeFile(join(root, "release-diff"), "")
      }
      const response = await pending
      const fresh = await app.inject(patchUrl)
      assert.equal(fresh.statusCode, 200, fresh.body)
      assert.match(Buffer.from(fresh.json().patch, "base64").toString(), /\\+restored/)
      console.log(response.statusCode)
    } finally {
      await app.close()
    }
  `, root], { env: { ...process.env, PATH: `${root}:${process.env.PATH}` } })
  assert.equal(stdout.trim(), "409")
})

it("fails explicitly instead of serving an empty-tree patch when the HEAD lookup fails transiently", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-git-headfail-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, "checkout")
  await mkdir(cwd)
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe", env })
  git("init", "-b", "main")
  git("remote", "add", "origin", "https://github.com/example/project.git")
  await writeFile(join(cwd, "notes.txt"), "committed\n")
  git("add", "notes.txt")
  git("-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "-m", "Add notes")
  await writeFile(join(cwd, "notes.txt"), "edited\n")
  await symlink(execFileSync("which", ["git"]).toString().trim(), join(root, "real-git"))
  await writeFile(join(root, "git"), `#!/bin/sh
case " $* " in
  *" rev-parse --quiet --verify HEAD "*) echo "fatal: transient failure" >&2; exit 128 ;;
  *) exec "$(dirname "$0")/real-git" "$@" ;;
esac
`, { mode: 0o700 })
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    const { workspaceFilePatch } = await import(${JSON.stringify(new URL("./session-git.ts", import.meta.url).href)})
    const result = await workspaceFilePatch(process.argv[1], ".", "notes.txt").then(
      patch => ({ patch: patch.toString("base64") }),
      error => ({ statusCode: error.statusCode, message: error.message }),
    )
    console.log(JSON.stringify(result))
  `, cwd], { env: { ...process.env, PATH: `${root}:${process.env.PATH}` } })
  assert.deepEqual(JSON.parse(stdout), { statusCode: 503, message: "Couldn't read the file's changes; try again." })
})

it("reads a patch without using checkout filter configuration", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "moyai-git-patch-filter-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" })
  git("init", "-b", "main")
  git("remote", "add", "origin", "https://github.com/example/project.git")
  await writeFile(join(cwd, "notes.txt"), "committed\n")
  git("add", "notes.txt")
  git("-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "-m", "Add notes")
  await writeFile(join(cwd, "notes.txt"), "edited\n")
  const expected = git("diff", "HEAD", "--", "notes.txt")
  await writeFile(join(cwd, ".gitattributes"), "notes.txt filter=fixture\n")
  git("config", "--local", "filter.fixture.required", "true")

  assert.deepEqual(await workspaceFilePatch(cwd, ".", "notes.txt"), expected)
})

it("finds untracked files in the selected checkout despite a different core.worktree", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-git-untracked-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, "checkout")
  const other = join(root, "other")
  await Promise.all([mkdir(cwd), mkdir(other)])
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" })
  git("init", "-b", "main")
  git("remote", "add", "origin", "https://github.com/example/project.git")
  git("config", "--local", "core.worktree", other)
  await writeFile(join(cwd, "notes.txt"), "new in the checkout\n")
  await writeFile(join(cwd, ".gitignore"), "ignored.txt\n")
  await writeFile(join(cwd, ".git", "info", "exclude"), "local-ignore.txt\n")
  await writeFile(join(cwd, "ignored.txt"), "ignored by the worktree\n")
  await writeFile(join(cwd, "local-ignore.txt"), "ignored by the repository\n")

  assert.match((await workspaceFilePatch(root, "checkout", "notes.txt")).toString(), /\+new in the checkout/)
  await assert.rejects(workspaceFilePatch(root, "checkout", "ignored.txt"), { statusCode: 404 })
  await assert.rejects(workspaceFilePatch(root, "checkout", "local-ignore.txt"), { statusCode: 404 })
})

it("reports a transient origin lookup failure as retryable", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-git-originfail-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, "checkout")
  await mkdir(cwd)
  execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "pipe" })
  await assert.rejects(workspaceFilePatch(cwd, ".", "notes.txt"), { statusCode: 409 })
  execFileSync("git", ["remote", "add", "origin", "https://github.com/example/project.git"], { cwd, stdio: "pipe" })
  await symlink(execFileSync("which", ["git"]).toString().trim(), join(root, "real-git"))
  await writeFile(join(root, "git"), `#!/bin/sh
case " $* " in
  *" config --local --get remote.origin.url "*) exit 128 ;;
  *) exec "$(dirname "$0")/real-git" "$@" ;;
esac
`, { mode: 0o700 })
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    const { workspaceFilePatch } = await import(${JSON.stringify(new URL("./session-git.ts", import.meta.url).href)})
    await workspaceFilePatch(process.argv[1], ".", "notes.txt").catch(error => console.log(error.statusCode))
  `, cwd], { env: { ...process.env, PATH: `${root}:${process.env.PATH}` } })

  assert.equal(stdout.trim(), "503")
})

it("distinguishes a missing HEAD from a transient HEAD lookup failure during handoff export", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "moyai-handoff-head-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "pipe" })
  execFileSync("git", ["remote", "add", "origin", "https://github.com/example/project.git"], { cwd })
  await symlink(execFileSync("which", ["git"]).toString().trim(), join(cwd, "real-git"))
  await writeFile(join(cwd, "git"), `#!/bin/sh
case " $* " in
  *" rev-parse "*" HEAD^{commit} "*) exit "$(cat "$(dirname "$0")/head-exit")" ;;
  *) exec "$(dirname "$0")/real-git" "$@" ;;
esac
`, { mode: 0o700 })
  for (const [exit, status] of [["1", "409"], ["128", "503"]]) {
    await writeFile(join(cwd, "head-exit"), exit)
    const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      const { exportLocalHandoff } = await import(${JSON.stringify(new URL("./session-git.ts", import.meta.url).href)})
      const sha = "a".repeat(40)
      await exportLocalHandoff(process.argv[1], { path: ".", repository: "example/project", branch: "main", base: sha, commit: sha })
        .catch(error => console.log(error.statusCode))
    `, cwd], { env: { ...process.env, PATH: `${cwd}:${process.env.PATH}` } })
    assert.equal(stdout.trim(), status)
  }
})

it("exports a committed diff that outlasts the workspace scan budget", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "moyai-handoff-slow-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim()
  const commit = (message: string) => git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", message)
  git("init", "-b", "main")
  git("remote", "add", "origin", "https://github.com/example/project.git")
  await writeFile(join(cwd, "notes.txt"), "base\n")
  git("add", "notes.txt")
  commit("Base")
  const base = git("rev-parse", "HEAD")
  await writeFile(join(cwd, "notes.txt"), "handoff\n")
  git("add", "notes.txt")
  commit("Change")
  const head = git("rev-parse", "HEAD")
  await symlink(execFileSync("which", ["git"]).toString().trim(), join(cwd, "real-git"))
  await writeFile(join(cwd, "git"), `#!/bin/sh
case " $* " in
  *" diff "*" --full-index "*) sleep ${SESSION_GIT_TIMEOUTS.scanMs / 1000 + 0.1} ;;
esac
exec "${cwd}/real-git" "$@"
`, { mode: 0o700 })
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    const { exportLocalHandoff } = await import(${JSON.stringify(new URL("./session-git.ts", import.meta.url).href)})
    const [root, base, commit] = process.argv.slice(1)
    const patch = await exportLocalHandoff(root, { path: ".", repository: "example/project", branch: "main", base, commit })
    console.log(patch.toString())
  `, cwd, base, head], { env: { ...process.env, PATH: `${cwd}:${process.env.PATH}` } })
  assert.match(stdout, /^\+handoff$/m)
})

async function startGitHttpRelay(repoRoot: string, repository: string, capability: string) {
  const backend = join(execFileSync("git", ["--exec-path"]).toString().trim(), "git-http-backend")
  const prefix = `/api/internal/git/${repository}.git`
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${capability}`) {
      res.writeHead(401)
      res.end()
      return
    }
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1")
    if (!parsed.pathname.startsWith(prefix)) {
      res.writeHead(404)
      res.end()
      return
    }
    const pathInfo = `/${repository}.git${parsed.pathname.slice(prefix.length)}`
    const child = spawn(backend, [], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: repoRoot,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: pathInfo,
        QUERY_STRING: parsed.search.slice(1),
        REQUEST_METHOD: req.method ?? "GET",
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        REMOTE_USER: "moyai",
      },
    })
    req.pipe(child.stdin)
    const chunks: Buffer[] = []
    child.stdout.on("data", chunk => chunks.push(chunk))
    child.on("close", () => {
      const output = Buffer.concat(chunks)
      const split = output.indexOf("\r\n\r\n")
      const headerSep = split >= 0 ? split : output.indexOf("\n\n")
      const sepLen = split >= 0 ? 4 : 2
      const headerText = headerSep >= 0 ? output.subarray(0, headerSep).toString("latin1") : ""
      const body = headerSep >= 0 ? output.subarray(headerSep + sepLen) : output
      let status = 200
      const headers: Record<string, string> = {}
      for (const line of headerText.split(/\r?\n/)) {
        const idx = line.indexOf(":")
        if (idx < 0) continue
        const key = line.slice(0, idx).trim()
        const value = line.slice(idx + 1).trim()
        if (key.toLowerCase() === "status") status = Number.parseInt(value, 10) || 200
        else headers[key] = value
      }
      res.writeHead(status, headers)
      res.end(body)
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = (server.address() as AddressInfo).port
  return { server, url: `http://127.0.0.1:${port}${prefix}` }
}

it("rebases a diverged branch onto the remote tip and succeeds on retry push (normal and shallow)", async t => {
  for (const shallow of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), `moyai-git-rebase-${shallow ? "shallow" : "full"}-`))
    t.after(() => rm(root, { recursive: true, force: true }))
    const repoRoot = join(root, "remote")
    const bare = join(repoRoot, "example/project.git")
    await mkdir(bare, { recursive: true })
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim()
    const commit = (cwd: string, msg: string) =>
      git(cwd, "-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "-m", msg)
    git(bare, "init", "--bare", "-b", "main")
    git(bare, "config", "http.receivepack", "true")

    const seed = join(root, "seed")
    git(root, "clone", `file://${bare}`, seed)
    await writeFile(join(seed, "base.txt"), "base\n")
    git(seed, "add", "base.txt")
    commit(seed, "Initial commit")
    git(seed, "push", "origin", "main")
    git(seed, "switch", "-c", "feature/rebase-me")
    await writeFile(join(seed, "shared.txt"), "v1\n")
    git(seed, "add", "shared.txt")
    commit(seed, "Start feature branch")
    git(seed, "push", "origin", "feature/rebase-me")

    const workspace = join(root, "workspace")
    const checkout = join(workspace, "repositories/example/project")
    await mkdir(join(workspace, "repositories/example"), { recursive: true })
    git(root, "clone", ...(shallow ? ["--depth", "1"] : []), "--branch", "feature/rebase-me", `file://${bare}`, checkout)
    git(checkout, "remote", "set-url", "origin", "https://github.com/example/project.git")

    // Remote advances on a different file while local commits another file.
    await writeFile(join(seed, "remote.txt"), "from remote\n")
    git(seed, "add", "remote.txt")
    commit(seed, "Remote commit")
    git(seed, "push", "origin", "feature/rebase-me")
    const remoteTip = git(bare, "rev-parse", "refs/heads/feature/rebase-me")

    await writeFile(join(checkout, "local.txt"), "from local\n")
    git(checkout, "add", "local.txt")
    commit(checkout, "Local commit")
    const localCommit = git(checkout, "rev-parse", "HEAD")

    const capability = "test-rebase-cap"
    const relay = await startGitHttpRelay(repoRoot, "example/project", capability)
    t.after(() => relay.server.close())

    const baseInput = {
      sessionId: "session", writerEpoch: 1, path: "repositories/example/project",
      repository: "example/project", branch: "feature/rebase-me", commit: localCommit,
      relay: { url: relay.url, capability },
    }
    await assert.rejects(pushWorkspaceBranch(workspace, baseInput), { statusCode: 409, reason: "non_fast_forward" })

    const rebasedCommit = await rebaseWorkspaceBranch(workspace, baseInput)
    assert.notEqual(rebasedCommit, localCommit)
    assert.equal(git(checkout, "rev-parse", "HEAD"), rebasedCommit)
    assert.equal(git(checkout, "rev-parse", "HEAD~1"), remoteTip)

    await pushWorkspaceBranch(workspace, { ...baseInput, commit: rebasedCommit })
    assert.equal(git(bare, "rev-parse", "refs/heads/feature/rebase-me"), rebasedCommit)
  }
})

it("rejects rebase on dirty tracked worktree and cleanly aborts on merge conflicts", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-git-rebase-err-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repoRoot = join(root, "remote")
  const bare = join(repoRoot, "example/project.git")
  await mkdir(bare, { recursive: true })
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim()
  const commit = (cwd: string, msg: string) =>
    git(cwd, "-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "-m", msg)
  git(bare, "init", "--bare", "-b", "main")
  git(bare, "config", "http.receivepack", "true")

  const seed = join(root, "seed")
  git(root, "clone", `file://${bare}`, seed)
  await writeFile(join(seed, "conflict.txt"), "base\n")
  git(seed, "add", "conflict.txt")
  commit(seed, "Initial commit")
  git(seed, "push", "origin", "main")
  git(seed, "switch", "-c", "feature/conflict")
  git(seed, "push", "origin", "feature/conflict")

  const workspace = join(root, "workspace")
  const checkout = join(workspace, "repositories/example/project")
  await mkdir(join(workspace, "repositories/example"), { recursive: true })
  git(root, "clone", "--branch", "feature/conflict", `file://${bare}`, checkout)
  git(checkout, "remote", "set-url", "origin", "https://github.com/example/project.git")

  await writeFile(join(seed, "conflict.txt"), "remote edit\n")
  git(seed, "add", "conflict.txt")
  commit(seed, "Remote edit")
  git(seed, "push", "origin", "feature/conflict")

  await writeFile(join(checkout, "conflict.txt"), "local edit\n")
  git(checkout, "add", "conflict.txt")
  commit(checkout, "Local edit")
  const localCommit = git(checkout, "rev-parse", "HEAD")

  const capability = "test-rebase-err-cap"
  const relay = await startGitHttpRelay(repoRoot, "example/project", capability)
  t.after(() => relay.server.close())

  const baseInput = {
    sessionId: "session", writerEpoch: 1, path: "repositories/example/project",
    repository: "example/project", branch: "feature/conflict", commit: localCommit,
    relay: { url: relay.url, capability },
  }

  await assert.rejects(rebaseWorkspaceBranch(workspace, { ...baseInput, branch: "feature/stale" }), {
    statusCode: 409, reason: "checkout_changed",
  })

  // Dirty tracked file blocks rebase before touching git history.
  await writeFile(join(checkout, "conflict.txt"), "uncommitted\n")
  await assert.rejects(rebaseWorkspaceBranch(workspace, baseInput), { statusCode: 409, reason: "rebase_dirty_worktree" })
  git(checkout, "checkout", "--", "conflict.txt")

  // Conflicting rebase fails with rebase_conflict and leaves checkout cleanly aborted at original HEAD.
  await assert.rejects(rebaseWorkspaceBranch(workspace, baseInput), { statusCode: 409, reason: "rebase_conflict" })
  assert.equal(git(checkout, "rev-parse", "HEAD"), localCommit)
  assert.equal(git(checkout, "symbolic-ref", "--short", "HEAD"), "feature/conflict")
  assert.equal(await stat(join(checkout, ".git/rebase-merge")).catch(() => null), null)
})

it("rejects automatic rebase when local history has a merge commit with merge-only edits", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-git-rebase-merge-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repoRoot = join(root, "remote")
  const bare = join(repoRoot, "example/project.git")
  await mkdir(bare, { recursive: true })
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim()
  const commit = (cwd: string, msg: string) =>
    git(cwd, "-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "commit", "-m", msg)
  git(bare, "init", "--bare", "-b", "main")
  git(bare, "config", "http.receivepack", "true")

  const seed = join(root, "seed")
  git(root, "clone", `file://${bare}`, seed)
  await writeFile(join(seed, "base.txt"), "base\n")
  git(seed, "add", "base.txt")
  commit(seed, "Initial commit")
  git(seed, "push", "origin", "main")
  git(seed, "switch", "-c", "feature/merge-only")
  git(seed, "push", "origin", "feature/merge-only")

  const workspace = join(root, "workspace")
  const checkout = join(workspace, "repositories/example/project")
  await mkdir(join(workspace, "repositories/example"), { recursive: true })
  git(root, "clone", "--branch", "feature/merge-only", `file://${bare}`, checkout)
  git(checkout, "remote", "set-url", "origin", "https://github.com/example/project.git")

  // Create a side branch and merge it with an edit stored only in the merge commit.
  git(checkout, "switch", "-c", "side")
  await writeFile(join(checkout, "side.txt"), "side\n")
  git(checkout, "add", "side.txt")
  commit(checkout, "Side commit")
  git(checkout, "switch", "feature/merge-only")
  await writeFile(join(checkout, "local.txt"), "local\n")
  git(checkout, "add", "local.txt")
  commit(checkout, "Local commit")
  git(checkout, "-c", "user.name=Moyai Test", "-c", "user.email=test@example.com", "merge", "--no-commit", "--no-ff", "side")
  await writeFile(join(checkout, "merge-only.txt"), "evil merge edit\n")
  git(checkout, "add", "merge-only.txt")
  commit(checkout, "Merge side with merge-only edit")
  const mergeCommit = git(checkout, "rev-parse", "HEAD")

  // Advance remote branch so push is non-fast-forward.
  await writeFile(join(seed, "remote.txt"), "remote\n")
  git(seed, "add", "remote.txt")
  commit(seed, "Remote commit")
  git(seed, "push", "origin", "feature/merge-only")

  const capability = "test-rebase-merge-cap"
  const relay = await startGitHttpRelay(repoRoot, "example/project", capability)
  t.after(() => relay.server.close())

  await assert.rejects(rebaseWorkspaceBranch(workspace, {
    sessionId: "session", writerEpoch: 1, path: "repositories/example/project",
    repository: "example/project", branch: "feature/merge-only", commit: mergeCommit,
    relay: { url: relay.url, capability },
  }), { statusCode: 409, reason: "rebase_failed" })
  assert.equal(git(checkout, "rev-parse", "HEAD"), mergeCommit)
  assert.equal(git(checkout, "symbolic-ref", "--short", "HEAD"), "feature/merge-only")
})

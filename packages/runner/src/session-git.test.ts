import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { parseGitStatus, pushWorkspaceBranch, workspaceRepositories } from "./session-git.js"

it("reads porcelain branch and worktree status, including detached HEAD", () => {
  assert.deepEqual(parseGitStatus([
    "# branch.oid 123", "# branch.head feature/docs", "# branch.upstream origin/feature/docs",
    "# branch.ab +2 -1", "? file with spaces.ts", "",
  ].join("\0")), { branch: "feature/docs", upstream: "origin/feature/docs", ahead: 2, dirty: true })
  assert.deepEqual(parseGitStatus("# branch.head (detached)\0"),
    { branch: null, upstream: null, ahead: null, dirty: false })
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
  assert.deepEqual(await workspaceRepositories(root), [{
    path, repository: "example/project", branch: "feature/docs", upstream: "origin/main", ahead: 1, dirty: true,
    lastCommit: { id: git("rev-parse", "HEAD"), subject: "Improve docs", body: "Describe the workflow." },
  }])
  await assert.rejects(pushWorkspaceBranch(root, {
    sessionId: "session", writerEpoch: 1, path, repository: "example/project", branch: "feature/docs",
    commit: git("rev-parse", "HEAD~"), token: "unused",
  }), /The checkout changed/)
  git("remote", "set-url", "origin", "https://example.com/example/project.git")
  assert.deepEqual(await workspaceRepositories(root), [])
})

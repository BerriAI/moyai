import { execFile } from "node:child_process"
import { copyFile, lstat, mkdtemp, opendir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { promisify } from "node:util"
import { GitHubRepoName, type RunnerGitPush, type SessionGitRepository } from "@moyai/shared"
import type { z } from "zod"
import { withGitHubCredentials } from "./github-credentials.js"

const exec = promisify(execFile)
const gitEnv = {
  PATH: process.env.PATH,
  LANG: "C",
  HOME: process.env.HOME,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = gitEnv, timeout = 5_000, signal?: AbortSignal) {
  const { stdout } = await exec("git", ["-c", "core.fsmonitor=false", "--no-optional-locks", ...args], {
    cwd, env, timeout, signal, maxBuffer: 2 * 1024 * 1024,
  })
  return stdout
}

function githubRepo(remote: string): string | undefined {
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+)$/i.exec(remote.trim())
  const parsed = GitHubRepoName.safeParse(match?.[1]?.replace(/\.git$/i, ""))
  if (parsed.success) return parsed.data
}

export function parseGitStatus(output: string) {
  let branch: string | null = null
  let upstream: string | null = null
  let ahead: number | null = null
  let dirty = false
  for (const entry of output.split("\0")) {
    if (entry.startsWith("# branch.head ")) {
      const head = entry.slice(14)
      branch = head === "(detached)" ? null : head
    } else if (entry.startsWith("# branch.upstream ")) {
      upstream = entry.slice(18)
    } else if (entry.startsWith("# branch.ab ")) {
      const match = /^# branch\.ab \+(\d+) -\d+$/.exec(entry)
      if (match) ahead = Number(match[1])
    } else if (entry && !entry.startsWith("# ")) {
      dirty = true
    }
  }
  return { branch, upstream, ahead, dirty }
}

async function directories(path: string) {
  const dir = await opendir(path).catch(() => null)
  if (!dir) return []
  const paths: string[] = []
  let seen = 0
  for await (const entry of dir) {
    if (entry.isDirectory() && !entry.name.startsWith(".")) paths.push(join(path, entry.name))
    if (++seen >= 256) break
  }
  return paths.sort((a, b) => a.localeCompare(b))
}

async function inspectRepo(root: string, cwd: string, signal: AbortSignal): Promise<SessionGitRepository | null> {
  if (signal.aborted) return null
  const readGit = (args: string[]) => git(cwd, args, gitEnv, 5_000, signal)
  const dotGit = await lstat(join(cwd, ".git")).catch(() => null)
  if (!dotGit || (!dotGit.isDirectory() && !dotGit.isFile())) return null
  const remote = await readGit(["config", "--local", "--get", "remote.origin.url"]).catch(() => "")
  const repository = githubRepo(remote)
  if (!repository) return null
  const [output, commit] = await Promise.all([
    readGit(["status", "--porcelain=v2", "--branch", "-z", "--ignore-submodules=dirty"]),
    readGit(["log", "-1", "--format=%H%x00%s%x00%b"]).catch(() => ""),
  ])
  const [id, subject = "", body = ""] = commit.split("\0")
  const status = parseGitStatus(output)
  if (!status.upstream && id && status.branch) {
    const base = (await readGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => "")).trim()
    if (base) {
      const count = (await readGit(["rev-list", "--count", `refs/remotes/${base}..${id}`]).catch(() => "")).trim()
      if (/^\d+$/.test(count)) {
        status.upstream = base
        status.ahead = Number(count)
      }
    }
  }
  return {
    path: relative(root, cwd) || ".", repository, ...status,
    lastCommit: id ? { id, subject: subject.slice(0, 256), body: body.trim().slice(0, 8_000) } : null,
  }
}

export async function workspaceRepositories(root: string) {
  const signal = AbortSignal.timeout(7_000)
  const children = await directories(root)
  const catalog = join(root, "repositories")
  const catalogDir = await lstat(catalog).catch(() => null)
  const candidates = [root]
  if (catalogDir?.isDirectory()) {
    for (const owner of (await directories(catalog)).slice(0, 40)) {
      candidates.push(...await directories(owner))
      if (signal.aborted || candidates.length >= 120) break
    }
  }
  candidates.push(...children)
  const repositories: SessionGitRepository[] = []
  for (let i = 0; i < Math.min(candidates.length, 160) && repositories.length < 20 && !signal.aborted; i += 8) {
    const batch = await Promise.all(candidates.slice(i, i + 8).map(cwd => inspectRepo(root, cwd, signal).catch(() => null)))
    repositories.push(...batch.filter(repo => repo !== null))
  }
  return repositories.slice(0, 20)
}

export class GitPushError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message) }
}

export async function withIsolatedGitObjects(cwd: string, push: (bare: string, env: NodeJS.ProcessEnv) => Promise<void>) {
  const [objects, format, shallow] = await Promise.all([
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]),
    git(cwd, ["rev-parse", "--show-object-format"]),
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "shallow"]),
  ])
  const bare = await mkdtemp(join(tmpdir(), "moyai-push-"))
  try {
    await git(bare, ["init", "--bare", `--object-format=${format.trim()}`])
    await copyFile(shallow.trimEnd(), join(bare, "shallow")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    await push(bare, { ...gitEnv, HOME: bare, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects.trimEnd() })
  } finally {
    await rm(bare, { recursive: true, force: true })
  }
}

export async function pushWorkspaceBranch(root: string, input: z.infer<typeof RunnerGitPush>) {
  const repo = (await workspaceRepositories(root)).find(item => item.path === input.path)
  if (!repo || repo.repository.toLowerCase() !== input.repository.toLowerCase() ||
      repo.branch !== input.branch || repo.lastCommit?.id !== input.commit) {
    throw new GitPushError("The checkout changed. Refresh the Git status and try again.", 409)
  }
  // Keep credentials away from workspace Git config, remotes, helpers and hooks.
  await withIsolatedGitObjects(join(root, repo.path), async (bare, isolatedEnv) => {
    const env = withGitHubCredentials({ ...isolatedEnv, GIT_ALLOW_PROTOCOL: "https" }, { GITHUB_TOKEN: input.token })
    await git(bare, [
      "-c", "http.followRedirects=false", "-c", "core.hooksPath=/dev/null", "push", "--porcelain", "--",
      `https://github.com/${input.repository}.git`, `${input.commit}:refs/heads/${input.branch}`,
    ], env, 45_000).catch((error: { stderr?: string; stdout?: string }) => {
      const output = `${error.stdout ?? ""}\n${error.stderr ?? ""}`
      if (/non-fast-forward|fetch first/i.test(output)) {
        throw new GitPushError("The remote branch has newer commits. Update your branch before opening a pull request.", 409)
      }
      if (/authentication failed|requested URL returned error: 401/i.test(output)) {
        throw new GitPushError("GitHub rejected the push credentials. Reconnect your GitHub account and try again.", 403)
      }
      if (/repository not found|requested URL returned error: 404/i.test(output)) {
        throw new GitPushError("GitHub could not find this repository. Check your access and the GitHub App installation.", 404)
      }
      if (/permission|denied|403|protected branch|repository rule/i.test(output)) {
        throw new GitPushError("GitHub denied the push. Check Contents write access and branch protection rules.", 403)
      }
      throw new GitPushError("Could not push the branch to GitHub. Try again shortly.", 502)
    })
  })
}

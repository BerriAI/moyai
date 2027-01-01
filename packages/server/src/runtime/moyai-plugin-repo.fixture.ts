import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const tempDirs: string[] = []

/** Removes every folder the helpers below made. Call it from `afterEach`. */
export function removeTempDirs(): void {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
}

export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

export function pluginManifest(id: string, extra: Record<string, string> = {}): string {
  const fields = { apiVersion: "moyai.ai/v1", kind: "MoyaiPlugin", id, name: id, version: "1.0.0", sdk: "^2.0.0", entry: "index.mjs", ...extra }
  return Object.entries(fields).map(([key, value]) => `${key}: ${value}\n`).join("")
}

export const GOOD_ENTRY = "export default function setup() {}\n"

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
}

export function commitFiles(dir: string, files: Record<string, string>): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content, "utf8")
  }
  git(dir, "add", ".")
  git(dir, "commit", "--allow-empty", "-m", "change")
  return git(dir, "rev-parse", "HEAD")
}

export function makePluginRepo(files: Record<string, string>): { url: string; dir: string; sha: string } {
  const dir = makeTempDir("moyai-plugin-test-repo-")
  git(dir, "init", "-b", "main")
  git(dir, "config", "user.email", "test@moyai.local")
  git(dir, "config", "user.name", "Test")
  // GitHub serves any reachable commit by SHA; a local repository needs this to do the same.
  git(dir, "config", "uploadpack.allowAnySHA1InWant", "true")
  return { url: `file://${dir}`, dir, sha: commitFiles(dir, files) }
}

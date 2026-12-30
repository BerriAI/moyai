import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


def run_as_runner(*args, timeout=10, **kwargs):
    return subprocess.run(
        args, user=1000, group=1000, extra_groups=[], timeout=timeout, check=True, **kwargs
    )


if len(sys.argv) == 2 and sys.argv[1] == "detach":
    assert (os.getuid(), os.geteuid()) == (1001, 1001)
    assert Path.home() == Path("/home/moyai-agent")
    assert "NoNewPrivs:\t1" in Path("/proc/self/status").read_text()
    if os.fork():
        os._exit(0)
    os.setsid()
    if os.fork():
        os._exit(0)
    Path.home().joinpath(".git-credentials").touch()
    Path("/workspace/child.pid").write_text(str(os.getpid()))
    while True:
        time.sleep(1)


control = "/usr/local/bin/moyai-agent-isolation"
run_as_runner(control, "reset")
run_as_runner(control, "exec", sys.executable, __file__, "detach")
pid_file = Path("/workspace/child.pid")
for _ in range(100):
    if pid_file.exists() and pid_file.read_text():
        break
    time.sleep(0.01)
pid = int(pid_file.read_text())
status = Path(f"/proc/{pid}/status")
assert "Uid:\t1001\t1001\t1001\t1001" in status.read_text()
assert Path("/home/moyai-agent/.git-credentials").exists()
run_as_runner(control, "reset")
if status.exists():
    assert "State:\tZ" in status.read_text()
assert not Path("/home/moyai-agent/.git-credentials").exists()
assert pid_file.exists(), "principal reset must preserve shared work"
print("UID teardown killed the setsid double-fork child and wiped its private home")

# A personal subscription CLI must not run as the runner or as the agent.
probe = """
import os, pathlib, subprocess, sys
assert (os.getuid(), os.geteuid(), os.getgid()) == (1002, 1002, 1002)
assert os.getgroups() == [1000]
assert pathlib.Path.home() == pathlib.Path("/home/moyai-subscription")
assert os.environ["TMPDIR"] == "/home/moyai-subscription/tmp"
assert "NoNewPrivs:\\t1" in pathlib.Path("/proc/self/status").read_text()
for private in (f"/proc/{sys.argv[1]}/environ", "/home/moyai-agent", "/home/runner-secret"):
    try:
        os.listdir(private) if os.path.isdir(private) else open(private).close()
    except PermissionError:
        continue
    raise AssertionError(private)
for mode in (["reset"], ["exec", "/usr/bin/id"], ["subscription", "reset"]):
    assert subprocess.run(["/usr/local/bin/moyai-agent-isolation", *mode]).returncode
pathlib.Path.home().joinpath(".credentials.json").write_text("token")
pathlib.Path("/workspace/subscription.txt").write_text("shared")
if os.fork():
    os._exit(0)
os.setsid()
pathlib.Path("/workspace/child.pid").write_text(str(os.getpid()))
import time
while True:
    time.sleep(1)
"""
secret = Path("/home/runner-secret")
secret.write_text("gateway key")
os.chown(secret, 1000, 1000)
secret.chmod(0o600)
pid_file.write_text("")
run_as_runner(control, "subscription", "reset")
keeper = subprocess.Popen(["sleep", "30"], user=1000, group=1000, extra_groups=[], env={"MOYAI_GATEWAY_KEY": "secret"})
run_as_runner(control, "subscription", "exec", sys.executable, "-c", probe, str(keeper.pid))
for _ in range(100):
    if pid_file.read_text():
        break
    time.sleep(0.01)
status = Path(f"/proc/{int(pid_file.read_text())}/status")
assert "Uid:\t1002\t1002\t1002\t1002" in status.read_text()
assert Path("/workspace/subscription.txt").read_text() == "shared"
credentials = "/home/moyai-subscription/.credentials.json"
assert subprocess.run([control, "exec", "/usr/bin/cat", credentials], user=1000, group=1000, extra_groups=[]).returncode
assert subprocess.run(["cat", credentials], user=1000, group=1000, extra_groups=[]).returncode
assert Path(credentials).exists()
run_as_runner(control, "subscription", "reset")
if status.exists():
    assert "State:\tZ" in status.read_text()
assert not Path(credentials).exists() and not Path("/home/moyai-subscription/tmp").exists()
keeper.kill()
secret.unlink()
Path("/workspace/subscription.txt").unlink()
print("Subscription CLI ran under its own UID, away from the runner and the agent")

run_as_runner("node", "--input-type=module", "-e", """
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { readFile } from "node:fs/promises"
import { promisify } from "node:util"
import { Display } from "/app/packages/runner/dist/computer/display.js"
const exec = promisify(execFile)
Display.prototype.page = async () => {}
const desktop = await Display.start()
try {
  const mousepad = await desktop.launchAgentApp("mousepad", ["--disable-server"], "inherit")
  const search = new AbortController()
  const exited = (code, signal) => new Error(`Mousepad exited before opening a window (${signal ?? `exit ${code}`})`)
  let window
  try {
    if (mousepad.exitCode !== null || mousepad.signalCode) throw exited(mousepad.exitCode, mousepad.signalCode)
    const { stdout } = await Promise.race([
      once(mousepad, "exit", { signal: search.signal }).then(([code, signal]) => { throw exited(code, signal) }),
      exec("xdotool", ["search", "--sync", "--limit", "1", "--onlyvisible", "--class", "mousepad"], {
        env: desktop.env, timeout: 30_000, signal: search.signal,
      }).catch(error => {
        throw new Error(error.killed ? "Mousepad did not open a window within 30 seconds" : "Could not look up the Mousepad window", { cause: error })
      }),
    ])
    window = stdout.trim()
  } finally {
    search.abort()
  }
  assert.ok(window, "the isolated editor must open on the shared display")
  const { stdout } = await exec("xprop", ["-id", window, "_NET_WM_PID"], { env: desktop.env })
  const pid = Number(stdout.match(/= (\\d+)/)?.[1])
  assert.ok(pid)
  assert.match(await readFile(`/proc/${pid}/status`, "utf8"), /Uid:\\s+1001\\s+1001\\s+1001\\s+1001/)
  const apps = await desktop.native("list_apps", {})
  assert.match(JSON.stringify(apps.content), /mousepad/i)
} finally {
  await desktop.close()
}
""", timeout=55)
print("Agent-controlled Mousepad opens on the shared desktop and runs as UID 1001")

with tempfile.TemporaryDirectory(dir="/workspace") as workspace, tempfile.TemporaryDirectory(dir="/workspace") as restored:
    os.chown(workspace, 1000, 1000)
    Path(workspace).chmod(0o2775)
    os.chown(restored, 1000, 1000)
    Path(restored).chmod(0o2775)
    run_as_runner("node", "--input-type=module", "-e", """
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { access, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { pathToFileURL } from "node:url"
import { resetAgent } from "/app/packages/runner/dist/agent-isolation.js"
import { createWorkspaceBundle, extractWorkspaceBundle, extractWorkspaceStream, restoreNativeState, streamBundle } from "/app/packages/runner/dist/workspace.js"
const workspace = process.argv[1]
const exec = promisify(execFile)
const agent = (command, ...args) => exec("/usr/local/bin/moyai-agent-isolation", ["exec", command, ...args])
const sessionFile = "/home/moyai-agent/.codex/sessions/conversation.jsonl"
const copilotSession = "/home/moyai-agent/.copilot/session-state/conversation/state.json"
const copilotConfig = "/home/moyai-agent/.copilot/config.json"
const alice = randomBytes(32).toString("base64url")
const bob = randomBytes(32).toString("base64url")
await writeFile(join(workspace, "shared.txt"), "shared work")
await writeFile(join(workspace, "large.bin"), randomBytes(3 * 1024 * 1024))
const restored = process.argv[2]
const verifyBundle = async bundle => {
  assert.ok(bundle.bytes > 2 * 1024 * 1024)
  const { stdout } = await exec("tar", ["-tf", bundle.path])
  assert.doesNotMatch(stdout, /conversation.jsonl|auth.json|state.json|config.json/)
  assert.equal(stdout.split("\\n")[0], ".moyai-private-native-state-v1")
  await resetAgent()
  assert.equal(await restoreNativeState(bundle, bob), false)
  await assert.rejects(agent("/usr/bin/test", "-e", sessionFile))
  assert.equal(await restoreNativeState(bundle, alice), true)
  await agent("/usr/bin/test", "-f", sessionFile)
  await agent("/usr/bin/test", "-f", copilotSession)
  await assert.rejects(agent("/usr/bin/test", "-e", "/home/moyai-agent/.codex/auth.json"))
  await assert.rejects(agent("/usr/bin/test", "-e", copilotConfig))
  await extractWorkspaceBundle(restored, bundle, true)
  await access(join(restored, "shared.txt"))
  await assert.rejects(access(join(restored, ".moyai-private-native-state-v1")))
  await rm(join(restored, "shared.txt"))
  await resetAgent()
  const result = await streamBundle(pathToFileURL(bundle.path).href, new Set(), body => extractWorkspaceStream(restored, body, alice))
  assert.equal(result.nativeRestored, true)
  assert.equal(result.bytes, bundle.bytes)
  await access(join(restored, "shared.txt"))
  await agent("/usr/bin/test", "-f", sessionFile)
  await assert.rejects(agent("/usr/bin/test", "-e", "/home/moyai-agent/.codex/auth.json"))
  await assert.rejects(access(join(restored, ".moyai-private-native-state-v1")))
}
await agent("/usr/bin/mkdir", "-p", "/home/moyai-agent/.codex/sessions", "/home/moyai-agent/.copilot/session-state/conversation")
await agent("/usr/bin/touch", sessionFile, "/home/moyai-agent/.codex/auth.json", copilotSession, copilotConfig)
await resetAgent({ preserveHome: true })
await agent("/usr/bin/test", "-f", sessionFile)
await createWorkspaceBundle(workspace, [".codex", ".copilot"], async bundle => {
  assert.equal((await readFile(bundle.path)).subarray(0, 4).toString("hex"), "28b52ffd")
  await rm(join(restored, "shared.txt"), { force: true })
  await verifyBundle(bundle)
}, undefined, alice)
const legacy = join(workspace, "legacy.tar.gz")
await exec("tar", ["-czf", legacy, "-C", workspace, "shared.txt"])
await rm(join(restored, "shared.txt"), { force: true })
await extractWorkspaceBundle(restored, { path: legacy, bytes: 0 })
assert.equal(await readFile(join(restored, "shared.txt"), "utf8"), "shared work")
await rm(legacy)
await resetAgent()
""", workspace, restored)
print("Checkpoint restores encrypted native state only for its original principal")

with tempfile.TemporaryDirectory() as bin_dir, tempfile.TemporaryDirectory(dir="/workspace") as workspace:
    Path(bin_dir).chmod(0o755)
    os.chown(workspace, 1000, 1000)
    Path(workspace).chmod(0o2775)
    tar = Path(bin_dir) / "tar"
    tar.write_text(f'#!/bin/sh\nsleep 5 &\necho "$$ $!" > "{workspace}/archive-pids"\nwait\n')
    tar.chmod(0o755)
    run_as_runner("node", "--input-type=module", "-e", r"""
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { DEFAULT_HARNESSES, RUNNER_TURN_SCOPE_HEADER } from "@moyai/shared"
import { AcpBridge } from "/app/packages/runner/dist/acp-bridge.js"
import { createRunnerApp } from "/app/packages/runner/dist/index.js"
const [workspaceDir, bin] = process.argv.slice(1)
process.env.PATH = bin + ":" + process.env.PATH
AcpBridge.prototype.runTurn = async (_request, _dir, _signal, emit) => {
  emit({ type: "complete", text: "admitted", blankFinal: false })
}
const app = createRunnerApp({ workspaceDir, computer: false })
try {
  const { turnAdmissionScope } = (await app.inject("/activity")).json()
  const headers = { [RUNNER_TURN_SCOPE_HEADER]: turnAdmissionScope }
  const ownership = { sessionId: "session", writerEpoch: 1 }
  const checkpoint = await app.inject({ method: "POST", url: "/checkpoint", headers, payload: {
    ...ownership, archiveBudgetMs: 1_000, uploadUrl: pathToFileURL(join(workspaceDir, "bundle")).href,
  } })
  assert.equal(checkpoint.statusCode, 500, checkpoint.body)
  assert.match(checkpoint.json().error, /timeout|timed out/i)
  const pids = (await readFile(join(workspaceDir, "archive-pids"), "utf8")).trim().split(" ")
  assert.equal(pids.length, 2)
  for (const pid of pids) {
    const status = await readFile(`/proc/${pid}/stat`, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error
    })
    if (status) assert.match(status, /\) Z /, `isolated archive process ${pid} is still live`)
  }
  const runId = "after-checkpoint"
  const turn = await app.inject({ method: "POST", url: "/turns", headers, payload: {
    ...ownership, runId, prompt: "report workspace", modelId: "model",
    harness: DEFAULT_HARNESSES.find(h => h.id === "custom"),
    gatewayBaseUrl: "https://gateway.example", gatewayApiKey: "",
    attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session",
      "x-moyai-run-id": runId, "x-moyai-harness-id": "custom" },
  } })
  assert.equal(turn.statusCode, 200, turn.body)
  assert.match(turn.body, /"type":"complete"/)
} finally {
  await app.close()
}
""", workspace, bin_dir)
print("Checkpoint timeout stops isolated tar and its child before admitting the next turn")

with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory(dir="/workspace") as restore:
    source = Path(tmp)
    source.chmod(0o755)
    repo = source / "repo"
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    archive = source / "workspace.tar.gz"
    subprocess.run(["tar", "-czf", str(archive), "-C", tmp, "repo"], check=True)
    archive.chmod(0o640)
    os.chown(archive, 1000, 1000)
    os.chown(restore, 1000, 1000)
    Path(restore).chmod(0o2775)
    run_as_runner("node", "--input-type=module", "-e", """
import { extractWorkspaceBundle } from "/app/packages/runner/dist/workspace.js"
await extractWorkspaceBundle(process.argv[1], { path: process.argv[2] })
""", restore, str(archive))
    assert Path(restore).stat().st_uid == 1000
    assert (Path(restore) / "repo" / ".git").stat().st_uid == 1001
    run_as_runner(control, "exec", "/usr/bin/git", "-C", str(Path(restore) / "repo"), "status", "--porcelain")
    attachment = run_as_runner("node", "--input-type=module", "-e", """
import { saveAttachment } from "/app/packages/runner/dist/attachments.js"
const response = new Response("file", { headers: { "content-length": "4" } })
console.log(await saveAttachment(process.argv[1], response, new AbortController().signal))
""", restore, capture_output=True, text=True).stdout.strip()
    assert Path(attachment).stat().st_mode & 0o777 == 0o640
    assert run_as_runner(control, "exec", "/bin/cat", attachment, capture_output=True).stdout == b"file"
    checkout = str(Path(restore) / "repo")
    raw_checkout = os.fsencode(restore) + b"/raw-\xff"
    run_as_runner("/usr/bin/git", "init", "-q", raw_checkout, umask=0o002)
    assert os.stat(raw_checkout).st_uid == 1000
    run_as_runner(control, "exec", "/bin/sh", "-c", """
set -e
echo tracked > example-secret.txt
git -c "safe.directory=$PWD" add example-secret.txt
git -c "safe.directory=$PWD" -c user.name=Example -c user.email=example@example.test commit -qm initial
""", cwd=raw_checkout)
    run_as_runner(control, "exec", "/usr/bin/git", "-C", checkout, "remote", "add", "origin", "https://github.com/example/repo.git")
    run_as_runner(control, "exec", "/bin/sh", "-c", """
set -e
git config filter.identity.clean 'id -u > filter.uid; cat'
echo 'tracked filter=identity' > .gitattributes
echo initial > tracked
git add .gitattributes tracked
git -c user.name=Example -c user.email=example@example.test commit -qm initial
echo changed-again > tracked
rm filter.uid
""", cwd=checkout)
    run_as_runner("node", "--input-type=module", "-e", """
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { openAttachment } from "/app/packages/runner/dist/attachments.js"
import { checkoutChanges, exportLocalHandoff, withIsolatedGitObjects, workspaceFilePatch, workspaceRepositories } from "/app/packages/runner/dist/session-git.js"
import { createWorkspaceBundle } from "/app/packages/runner/dist/workspace.js"
const root = process.argv[1]
const exec = promisify(execFile)
const git = (...args) => exec("git", args, { cwd: root })
const agent = (binary, ...args) => exec("/usr/local/bin/moyai-agent-isolation", ["exec", binary, ...args])
await git("init", "-q")
await git("remote", "add", "origin", "https://github.com/example/root.git")
assert.equal((await workspaceRepositories(root, ".")).repositories[0]?.repository, "example/root")
assert.equal((await workspaceRepositories(root, "repo")).repositories[0]?.dirty, true)
assert.ok(await checkoutChanges(root, "repo"))
assert.match((await workspaceFilePatch(root, "repo", "tracked")).toString(), /changed-again/)
const checkout = join(root, "repo")
const gitInCheckout = (...args) => exec("/usr/local/bin/moyai-agent-isolation", ["exec", "/usr/bin/git", ...args], { cwd: checkout })
const base = (await gitInCheckout("rev-parse", "HEAD")).stdout.trim()
const branch = (await gitInCheckout("branch", "--show-current")).stdout.trim()
await gitInCheckout("add", "tracked")
await gitInCheckout("-c", "user.name=Example", "-c", "user.email=example@example.test", "commit", "-qm", "local change")
const commit = (await gitInCheckout("rev-parse", "HEAD")).stdout.trim()
const objects = join(checkout, ".git", "objects")
await agent("/usr/bin/chmod", "0700", objects)
try {
  await assert.rejects(readFile(join(objects, commit.slice(0, 2), commit.slice(2))), { code: "EACCES" })
  const patch = await exportLocalHandoff(root, { path: "repo", repository: "example/repo", branch, base, commit })
  const lines = patch.toString().split(String.fromCharCode(10))
  assert.ok(lines.includes("-initial") && lines.includes("+changed-again"))
} finally {
  await agent("/usr/bin/chmod", "0755", objects)
}
const privateDir = join(root, "runner-only")
await mkdir(privateDir, { mode: 0o700 })
const privateFile = join(privateDir, "file")
await writeFile(privateFile, "runner-only fixture")
await withIsolatedGitObjects(checkout, async bare => {
  const config = join(bare, "config")
  const original = await readFile(config)
  await assert.rejects(agent("/bin/touch", config))
  assert.deepEqual(await readFile(config), original)
})
const shallow = join(checkout, ".git", "shallow")
await agent("/bin/ln", "-s", privateFile, shallow)
await assert.rejects(withIsolatedGitObjects(checkout, async () => assert.fail("must not copy a symlink")))
await agent("/bin/rm", shallow)
await symlink(privateFile, join(root, "attachment-link"))
await assert.rejects(openAttachment(root, "attachment-link"))
await createWorkspaceBundle(root, [], async bundle => {
  const { stdout } = await exec("tar", ["-tf", bundle.path])
  assert.doesNotMatch(stdout, /runner-only[/]file/)
  assert.match(stdout, /example-secret.txt/)
})
""", restore)
    uid = Path(checkout) / "filter.uid"
    assert not uid.exists() or uid.read_text().strip() == "1001"
print("UID 1001 can run Git in a restored checkout without a safe.directory override")
print("UID 1001 can read files downloaded by the runner")
print("Git executed against an agent checkout cannot run filters as UID 1000")
print("Runner-owned checkout works; agent cannot modify push config or read runner-only files through shallow metadata, attachments, or archives")

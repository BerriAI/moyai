import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


def run_as_runner(*args, **kwargs):
    return subprocess.run(
        args, user=1000, group=1000, extra_groups=[], timeout=10, check=True, **kwargs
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
import { checkoutChanges, workspaceFilePatch, workspaceRepositories } from "/app/packages/runner/dist/session-git.js"
import { createWorkspaceBundle } from "/app/packages/runner/dist/workspace.js"
const root = process.argv[1]
assert.equal((await workspaceRepositories(root, "repo")).repositories[0]?.dirty, true)
assert.ok(await checkoutChanges(root, "repo"))
assert.match((await workspaceFilePatch(root, "repo", "tracked")).toString(), /changed-again/)
await createWorkspaceBundle(root, [], async () => {})
""", restore)
    uid = Path(checkout) / "filter.uid"
    assert not uid.exists() or uid.read_text().strip() == "1001"
print("UID 1001 can run Git in a restored checkout without a safe.directory override")
print("UID 1001 can read files downloaded by the runner")
print("Git executed against an agent checkout cannot run filters as UID 1000")

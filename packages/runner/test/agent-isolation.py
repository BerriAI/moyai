import os
from pathlib import Path
import subprocess
import sys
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

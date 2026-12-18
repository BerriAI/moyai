"""Keep detached CLI and browser processes under the lifetime of xterm."""

import ctypes
import os
import signal
import subprocess
import sys
from pathlib import Path


def stop(signum, frame):
    raise SystemExit(0)


# Linux reparents orphaned descendants to this process, even if a CLI
# launches its browser in a new session outside xterm's process group.
PR_SET_CHILD_SUBREAPER = 36
if ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
    raise RuntimeError("Could not supervise terminal processes")

signal.signal(signal.SIGTERM, stop)
try:
    subprocess.run(["xterm", *sys.argv[1:]])
finally:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    # Each exit can reparent more children here. Reap them before the
    # runner removes the temporary home so no late writes recreate it.
    children = Path("/proc/thread-self/children")
    while True:
        # /proc can omit children during concurrent exits. Only waitpid
        # reporting ECHILD proves the supervisor has finished reaping.
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            break
        if pid:
            continue
        pids = children.read_text().split()
        for pid in pids:
            try:
                os.kill(int(pid), signal.SIGKILL)
            except ProcessLookupError:
                pass
        for pid in pids:
            os.waitpid(int(pid), 0)

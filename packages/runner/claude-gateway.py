#!/usr/bin/python3 -I
"""Run only in the private Claude Code home. Never read the Claude account files."""
import getpass
import json
import os
from pathlib import Path
import re
import subprocess
import sys

CLIENT = "/usr/local/bin/claude"
PAIR = Path.home() / ".litellm-connection"


def main(args):
    if args[:4] == ["auth", "login", "--claudeai", "--email"] and len(args) == 5:
        if not sys.stdin.isatty():
            return 1
        print("Use your own LiteLLM key and the token from Your connections.")
        print("Do not paste your Claude credentials here.")
        key = getpass.getpass("LiteLLM virtual key: ")
        grant = getpass.getpass("LiteLLM connection token: ")
        if not re.fullmatch(r"sk-[A-Za-z0-9_-]+", key) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", grant):
            print("Invalid LiteLLM connection. Close this screen and reconnect.")
            return 1
        if subprocess.run([CLIENT, *args], check=False).returncode:
            return 1
        with PAIR.open("x", encoding="utf8") as output:
            json.dump([key, grant], output)
        return 0
    if not PAIR.is_file():
        return 1
    if args == ["auth", "status", "--json"]:
        os.execv(CLIENT, [CLIENT, *args])
    if args[:1] != ["-p"]:
        return 1
    route = os.environ.get("MOYAI_CLAUDE_GATEWAY_URL", "")
    if not re.fullmatch(r"https://[A-Za-z0-9.-]+(?::[0-9]+)?/anthropic/claude-code/[A-Za-z0-9_-]{1,128}", route):
        return 1
    key, grant = json.loads(PAIR.read_text(encoding="utf8"))
    headers = f"x-litellm-api-key: {key}\nx-litellm-claude-connection-token: {grant}"
    env = {name: os.environ[name] for name in ("HOME", "PATH", "LANG", "USER", "LOGNAME")}
    os.execve(CLIENT, [CLIENT, *args], {**env, "ANTHROPIC_BASE_URL": route, "ANTHROPIC_CUSTOM_HEADERS": headers})


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

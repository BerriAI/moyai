import json
import os
import subprocess
import sys
import tomllib
from importlib.metadata import version
from pathlib import Path

LOCKFILES = {
    "package-lock.json", ".package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock",
    "bun.lock", "bun.lockb", "poetry.lock", "Pipfile.lock", "Cargo.lock", "go.sum", "flake.lock",
}
# A dependency scanner reports every package these trees name, installed or not.
SCANNED = ("/opt/hermes-src", "/opt/hermes", "/opt/hermes-python", "/app")
NPM_FLOORS = {"sharp": (0, 35, 5), "cross-spawn": (7, 1, 1)}
PYTHON_FLOORS = {"urllib3": (2, 8, 1)}


def release(text):
    return tuple(int(part) for part in text.split("-")[0].split(".")[:3])


problems = []
for root in SCANNED:
    assert Path(root).is_dir(), root
    for directory, _, files in os.walk(root):
        problems += [f"lockfile {directory}/{name}" for name in LOCKFILES.intersection(files)]
        package = Path(directory)
        floor = NPM_FLOORS.get(package.name)
        if floor and package.parent.name == "node_modules" and "package.json" in files:
            found = json.loads((package / "package.json").read_text())["version"]
            if release(found) < floor:
                problems.append(f"{package} is {found}")
        # Hermes reads uv.lock to tell what its venv provides to a plugin, so it stays and has to be patched.
        if "uv.lock" in files:
            for locked in tomllib.loads((package / "uv.lock").read_text())["package"]:
                if locked["name"] in PYTHON_FLOORS and release(locked["version"]) < PYTHON_FLOORS[locked["name"]]:
                    problems.append(f"{package}/uv.lock names {locked['name']} {locked['version']}")

problems += [f"Hermes {name} is {version(name)}" for name, floor in PYTHON_FLOORS.items() if release(version(name)) < floor]
# Only the ensurepip wheel stays: python3 -m venv builds a sandbox venv's pip from it.
if subprocess.run([sys._base_executable, "-c", "import pip"], capture_output=True).returncode == 0:
    problems.append(f"{sys._base_executable} has pip installed")
if Path("/app/packages/server/node_modules/@temporalio/core-bridge/sdk-core").exists():
    problems.append("Temporal core-bridge ships its Rust sources")

assert not problems, "\n".join(problems)
print("Image carries no unused lockfiles, no Hermes pip and no package below its patched version")

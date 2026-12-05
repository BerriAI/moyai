"""The desktop helper revision is shared by the running app and workspace image builder."""
from __future__ import annotations

import hashlib
from pathlib import Path

FILES = ("desktop.py", "browser_guest.py", "browser_driver.py", "ocu_guest.py")


def read_bundle(directory: Path) -> dict[str, bytes]:
    return {name: (directory / name).read_bytes() for name in FILES}


def revision(files: dict[str, bytes]) -> str:
    return hashlib.sha256(b"".join(files[name] for name in FILES)).hexdigest()

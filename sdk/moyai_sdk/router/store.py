"""Where the table lives. Implement Store to back the router with a database."""

from __future__ import annotations

import json
import os
import tempfile
from abc import ABC, abstractmethod
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from .models import JSONDict

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None


class Store(ABC):
    """Load and save the table as a plain dict (see Table.to_dict)."""

    @abstractmethod
    def load(self) -> JSONDict | None:
        """The saved table, or None when nothing has been saved yet."""

    @abstractmethod
    def save(self, data: JSONDict) -> None: ...

    @contextmanager
    def lock(self) -> Iterator[None]:
        """Held around each read-modify-write. Override with a row lock or transaction for a database."""
        yield


class MemoryStore(Store):
    def __init__(self, data: JSONDict | None = None) -> None:
        self.data = data

    def load(self) -> JSONDict | None:
        return json.loads(json.dumps(self.data)) if self.data is not None else None

    def save(self, data: JSONDict) -> None:
        self.data = json.loads(json.dumps(data))


class JSONFileStore(Store):
    """One JSON file, written atomically, with a lock file so several processes can record safely."""

    def __init__(self, path: str | os.PathLike[str]) -> None:
        self.path = Path(path)

    def __repr__(self) -> str:
        return f"JSONFileStore({str(self.path)!r})"

    def load(self) -> JSONDict | None:
        if not self.path.exists():
            return None
        return json.loads(self.path.read_text())

    def save(self, data: JSONDict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(self.path.parent), prefix=self.path.name, suffix=".tmp")
        try:
            with os.fdopen(fd, "w") as handle:
                json.dump(data, handle, separators=(",", ":"))
            os.replace(tmp, self.path)
        except BaseException:
            if os.path.exists(tmp):
                os.unlink(tmp)
            raise

    @contextmanager
    def lock(self) -> Iterator[None]:
        if fcntl is None:
            yield
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with open(str(self.path) + ".lock", "w") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(handle, fcntl.LOCK_UN)

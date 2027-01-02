"""Build the offline chart from a local upstream source archive (maintainers only)."""

import gzip
import io
from pathlib import Path
import sys
import tarfile

COMMIT = "0ffc3cf1b75b88027dd208582366944e7bb0dd2d"
ROOT = Path(__file__).parent
PREFIX = f"OpenSandbox-{COMMIT}/"


def chart_path(name):
    if name == PREFIX + "LICENSE":
        return "LICENSE"
    if not name.startswith(PREFIX + "manifests/charts/"):
        return None
    component, path = name.removeprefix(PREFIX + "manifests/charts/").split("/", 1)
    if path.startswith((".", "README")):
        return None
    return path if component == "opensandbox" else f"charts/{component}/{path}"


files = {}
with tarfile.open(sys.argv[1]) as source:
    for member in source:
        if member.isfile() and (path := chart_path(member.name)):
            files[path] = source.extractfile(member).read()

assert {"Chart.yaml", "LICENSE", "charts/server/values.yaml"} <= files.keys()
files["values.yaml"] = (ROOT / "values.yaml").read_bytes()
buffer = io.BytesIO()
with tarfile.open(fileobj=buffer, mode="w") as chart:
    for path, content in sorted(files.items()):
        entry = tarfile.TarInfo("opensandbox/" + path)
        entry.size = len(content)
        chart.addfile(entry, io.BytesIO(content))
(ROOT / "opensandbox-1.3.1.tgz").write_bytes(gzip.compress(buffer.getvalue(), mtime=0))

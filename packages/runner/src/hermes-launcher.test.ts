import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

test("seeds an empty Hermes catalog cache without replacing an existing catalog", (t) => {
  const launcher = fileURLToPath(new URL("../hermes-launcher.py", import.meta.url))
  const result = spawnSync("python3", ["-c", `
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
import sys

seed = run_path(sys.argv[1])["seed_model_catalog"]
with TemporaryDirectory() as root:
    home = Path(root) / "profile"
    bundled = Path(root) / "bundled.json"
    bundled.write_text('{"version":1,"providers":{}}')
    catalog = home / "cache" / "model_catalog.json"
    seed(home, bundled)
    assert catalog.read_bytes() == bundled.read_bytes()
    catalog.write_text('{"version":2,"providers":{}}')
    seed(home, bundled)
    assert catalog.read_text() == '{"version":2,"providers":{}}'
`, launcher], { encoding: "utf8" })
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return t.skip("python3 not installed")
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})

test("seeds the separate models.dev registry without replacing a profile's cache", (t) => {
  const launcher = fileURLToPath(new URL("../hermes-launcher.py", import.meta.url))
  const result = spawnSync("python3", ["-c", `
from os import utime
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
import sys

seed = run_path(sys.argv[1])["seed_models_dev_registry"]
with TemporaryDirectory() as root:
    home = Path(root) / "profile"
    bundled = Path(root) / "bundled.json"
    bundled.write_text('{"provider":{"models":{}}}')
    utime(bundled, (946684800, 946684800))
    registry = home / "models_dev_cache.json"
    seed(home, bundled)
    assert registry.read_bytes() == bundled.read_bytes()
    assert registry.stat().st_mtime_ns == bundled.stat().st_mtime_ns
    registry.write_text('{"another-provider":{"models":{}}}')
    seed(home, bundled)
    assert registry.read_text() == '{"another-provider":{"models":{}}}'
`, launcher], { encoding: "utf8" })
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return t.skip("python3 not installed")
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})

test("limits gateway plugin recovery wait only for ACP launches", (t) => {
  const launcher = fileURLToPath(new URL("../hermes-launcher.py", import.meta.url))
  const result = spawnSync("python3", ["-c", `
import os
import sys
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

launcher = sys.argv[1]
with TemporaryDirectory() as root:
    home = Path(root)
    cache = home / "cache"
    cache.mkdir()
    (cache / "model_catalog.json").touch()
    for command, expected in [("acp", "1"), ("gateway", None)]:
        with patch.dict(os.environ), patch.dict(sys.modules, {
            "hermes_constants": SimpleNamespace(get_hermes_home=lambda: home)
        }), patch.object(sys, "argv", [launcher, command]), patch.object(os, "execv") as execv:
            os.environ.pop("COMMIT_HERMES_ACP", None)
            run_path(launcher, run_name="__main__")
            execv.assert_called_once_with("/opt/hermes/bin/hermes-cli", ["hermes", command])
            assert os.environ.get("COMMIT_HERMES_ACP") == expected
`, launcher], { encoding: "utf8" })
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return t.skip("python3 not installed")
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})

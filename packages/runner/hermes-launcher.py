#!/opt/hermes/bin/python
import os
import shutil
import sys
from tempfile import NamedTemporaryFile


def seed_model_catalog(home, bundled):
    seed_cache(home / "cache" / "model_catalog.json", bundled)


def seed_models_dev_registry(home, bundled):
    seed_cache(home / "models_dev_cache.json", bundled, preserve_mtime=True)


def seed_cache(destination, bundled, preserve_mtime=False):
    if destination.exists():
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=destination.parent) as seed:
        with open(bundled, "rb") as source:
            shutil.copyfileobj(source, seed)
        seed.flush()
        if preserve_mtime:
            shutil.copystat(bundled, seed.name)
            os.chmod(seed.name, 0o600)
        try:
            os.link(seed.name, destination)
        except FileExistsError:
            pass


if __name__ == "__main__":
    if sys.argv[1:2] == ["acp"]:
        from hermes_constants import get_hermes_home

        os.environ["COMMIT_HERMES_ACP"] = "1"
        home = get_hermes_home()
        for seed, bundled in (
            (seed_model_catalog, "/opt/hermes-src/apps/docs/public/api/model-catalog.json"),
            (seed_models_dev_registry, "/opt/hermes-src/models-dev-registry.json"),
        ):
            try:
                seed(home, bundled)
            except OSError as error:
                print(f"Hermes cache seed unavailable: {error.strerror}", file=sys.stderr)
    os.execv("/opt/hermes/bin/hermes-cli", ["hermes", *sys.argv[1:]])

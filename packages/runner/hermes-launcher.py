#!/opt/hermes/bin/python
import os
import shutil
import sys
from tempfile import NamedTemporaryFile


def seed_model_catalog(home, bundled):
    cache = home / "cache"
    catalog = cache / "model_catalog.json"
    if catalog.exists():
        return
    cache.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=cache) as seed:
        with open(bundled, "rb") as source:
            shutil.copyfileobj(source, seed)
        seed.flush()
        try:
            os.link(seed.name, catalog)
        except FileExistsError:
            pass


if __name__ == "__main__":
    if sys.argv[1:2] == ["acp"]:
        from hermes_constants import get_hermes_home

        os.environ["MOYAI_HERMES_ACP"] = "1"
        try:
            seed_model_catalog(get_hermes_home(), "/opt/hermes-src/apps/docs/public/api/model-catalog.json")
        except OSError as error:
            print(f"Hermes catalog seed unavailable: {error.strerror}", file=sys.stderr)
    os.execv("/opt/hermes/bin/hermes-cli", ["hermes", *sys.argv[1:]])

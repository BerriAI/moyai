"""Package a chart with the exact image published by the same release workflow."""
import argparse
import hashlib
import json
import re
import shutil
import subprocess
import tempfile
from pathlib import Path


MAINTENANCE_FILES = (
    'render-singleton-maintenance.py',
    'requirements-singleton-maintenance.txt',
)


def verify_configuration_policy(source: Path) -> None:
    """The chart and corresponding application must ship the same policy."""
    chart = source / 'files/config-policy.json'
    runtime = source.parents[1] / 'native/src/moyai/configuration-policy.json'
    try:
        content = chart.read_bytes()
        if content != runtime.read_bytes():
            raise ValueError
        projection = json.loads(content)
        fingerprint = projection.pop('fingerprint')
        actual = hashlib.sha256(json.dumps(
            projection, sort_keys=True, separators=(',', ':'),
        ).encode()).hexdigest()
        if projection['version'] != 1 or fingerprint != actual:
            raise ValueError
    except (OSError, ValueError, KeyError, TypeError):
        raise ValueError('Regenerate and verify application/Helm configuration policy before packaging.') from None


def build(source: Path, output: Path, digest: str, revision: str) -> None:
    if not re.fullmatch(r'sha256:[a-f0-9]{64}', digest) or not re.fullmatch(r'[a-f0-9]{40}', revision):
        raise ValueError('Supply the published image digest and full source revision.')
    verify_configuration_policy(source)
    scripts = source.parents[1] / 'scripts'
    for name in MAINTENANCE_FILES:
        path = scripts / name
        if not path.is_file() or path.is_symlink():
            raise ValueError(f'Missing regular release input: scripts/{name}')
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as temporary:
        chart = Path(temporary) / 'moyai'
        shutil.copytree(source, chart)
        (chart / 'scripts').mkdir(exist_ok=True)
        for name in MAINTENANCE_FILES:
            destination = chart / 'scripts' / name
            shutil.copyfile(scripts / name, destination)
            destination.chmod(0o644)  # Invoke the packaged helper with Python.
        values = chart / 'values.yaml'
        text = values.read_text()
        if text.count('  digest: ""') != 1:
            raise ValueError('Expected one release-image digest placeholder.')
        values.write_text(text.replace('  digest: ""', f'  digest: "{digest}"'))
        subprocess.run(['helm', 'package', str(chart), '--app-version', revision,
                        '--destination', str(output.resolve())], check=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--digest', required=True)
    parser.add_argument('--revision', required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    build(Path(__file__).resolve().parents[1] / 'charts/moyai', args.output, args.digest, args.revision)

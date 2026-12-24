"""Download, verify and unpack the Electron release app/packaging/electron-runtime.lock.json names."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from harness_runtime import HOST, fetch, locked

ROOT = Path(__file__).resolve().parents[2]
LOCK = 'app/packaging/electron-runtime.lock.json'
RELEASES = 'https://github.com/electron/electron/releases/download/'


def prepare(cache_dir, root=ROOT, platform=HOST):
    """The unpacked Electron.app (on Windows the root holding electron.exe) and what the release receipt says of it. The
    directory is named by the archive's hash and gets that name once it is complete, so one that is there is taken as it is."""
    lock = locked(json.loads((Path(root) / LOCK).read_text(encoding='utf-8')), platform)
    if not lock['url'].startswith(RELEASES):
        raise ValueError('invalid_electron_lock')
    cache_dir = Path(cache_dir).resolve()
    destination = cache_dir / f'electron-v{lock["version"]}-{platform}-{lock["sha256"][:12]}'
    if not destination.is_dir():
        archive = fetch(lock['url'], cache_dir / lock['archive'], lock['sha256'])
        with tempfile.TemporaryDirectory(prefix='.electron-runtime-', dir=cache_dir) as temporary:
            staging = Path(temporary) / 'extract'
            if platform.startswith('win32'):
                with zipfile.ZipFile(archive) as packed: packed.extractall(staging)
            else:
                # zipfile drops symlinks; ditto keeps the framework links and mode bits.
                subprocess.run(['/usr/bin/ditto', '-x', '-k', str(archive), str(staging)], check=True, timeout=300)
            staging.rename(destination)
        archive.unlink()
    app = destination if platform.startswith('win32') else destination / 'Electron.app'
    return app, dict(version=lock['version'], platform=platform, sha256=lock['sha256'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cache', type=Path, default=ROOT / '.local/cache/electron-runtime')
    app, release = prepare(parser.parse_args().cache)
    print(json.dumps(dict(app=str(app), **release)))

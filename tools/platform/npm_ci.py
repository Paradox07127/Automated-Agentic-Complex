#!/usr/bin/env python3
"""npm_ci.py DIR [OPTION...]: npm ci OPTION... in DIR, unless its node_modules came from the same package-lock.json, package.json and node
and npm has changed nothing in it since.
With AAC_NPM_FORCE=1, which gate.py --no-cache sets, it always installs. Install scripts do not run."""
import hashlib
import os
from pathlib import Path
import subprocess
import sys


# npm rewrites the last one, its record of what is installed, on every install, uninstall and link.
INPUTS = ('package-lock.json', 'package.json', 'node_modules/.package-lock.json')


def main(folder, *options):
    node = subprocess.run(['node', '--version'], check=True, capture_output=True).stdout

    def key():
        held = [path.read_bytes() if (path := folder / name).is_file() else b'' for name in INPUTS]
        return hashlib.sha256(b'\0'.join([*held, node])).hexdigest()
    stamp = folder / 'node_modules/.lock-key'
    if not os.environ.get('AAC_NPM_FORCE') and stamp.is_file() and stamp.read_text(encoding='utf-8') == key():
        print('npm ci: unchanged')
        return 0
    # Before npm: an install that stops half-way leaves no stamp.
    stamp.unlink(missing_ok=True)
    done = subprocess.run(['npm.cmd' if os.name == 'nt' else 'npm', 'ci', '--ignore-scripts', '--prefer-offline', '--no-audit',
                           '--no-fund', *options], cwd=folder)
    if not done.returncode:
        stamp.write_text(key(), encoding='utf-8')
    return done.returncode


if __name__ == '__main__':
    sys.exit(main(Path(sys.argv[1]).resolve(), *sys.argv[2:]))

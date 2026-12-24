#!/usr/bin/env python3
"""Deploys the mocap service on an Apple Silicon Mac.

usage: python3 setup_mac.py DIR [--yes]
Lists what it downloads and asks first (not with --yes), then makes DIR/venv (this Python 3.12's venv with
requirements-instant-mac.lock), DIR/InstantHMR and DIR/weights with what the service needs, then loads its models once,
which has Core ML compile them. What is already in place is kept, so a failed run can be repeated. Prints the command the
service is started with.
"""
import argparse
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from mocap.setup_windows import PORT, REPOSITORY, confirm, fail, fetch_instant, load_instant, make_venv, run  # noqa: E402


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('dir')
    p.add_argument('--yes', action='store_true', help='do not ask before downloading')
    args = p.parse_args()
    if sys.platform != 'darwin' or os.uname().machine != 'arm64':
        fail('this sets up an Apple Silicon Mac; on Windows use setup_windows.py')
    if sys.version_info[:2] != (3, 12):
        fail(f'requirements-instant-mac.lock is for Python 3.12; this is {sys.version.split()[0]}')
    here = REPOSITORY / 'mocap'
    root = Path(args.dir).resolve()
    confirm('0.9 GB', 'an Apple Silicon Mac', root, args.yes)
    python = make_venv(root / 'venv')
    run('packages', [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', '--require-hashes',
                     '-r', str(here / 'requirements-instant-mac.lock')])
    fetch_instant(root)
    load_instant(python, root)

    print('\nready. Local command for the mocap service:')
    print(f'"{python}" -I "{here / "server.py"}" --port {PORT} --weights-dir "{root / "weights"}" '
          f'--instanthmr-dir "{root / "InstantHMR"}"')


if __name__ == '__main__':
    main()

#!/usr/bin/env python3
"""Deploys the mocap service on an Apple Silicon Mac.

usage: python3 setup_mac.py DIR [--yes]
Lists what it downloads and asks first (not with --yes), then makes DIR/venv (this Python 3.12's venv with requirements-mac.lock), DIR/InstantHMR and DIR/weights with what the instant
backend needs, then loads its models once, which has Core ML compile them. What is already in place is kept, so a failed
run can be repeated. Prints the command the service is started with. The FAH code and weights are not fetched; that command
looks for them in DIR.
"""
import argparse
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from mocap.setup_windows import PORT, REPOSITORY, confirm, fail, fetch_instant, load_instant, run  # noqa: E402


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('dir')
    p.add_argument('--yes', action='store_true', help='do not ask before downloading')
    args = p.parse_args()
    if sys.platform != 'darwin' or os.uname().machine != 'arm64':
        fail('this sets up an Apple Silicon Mac; on Windows use setup_windows.py')
    if sys.version_info[:2] != (3, 12):
        fail(f'requirements-mac.lock is for Python 3.12; this is {sys.version.split()[0]}')
    here = REPOSITORY / 'mocap'
    root = Path(args.dir).resolve()
    confirm('2.2 GB', 'an Apple Silicon Mac', root, args.yes)
    venv = root / 'venv'
    python = venv / 'bin' / 'python3'

    # venv over an interrupted venv runs ensurepip again.
    if not python.exists() or subprocess.run([str(python), '-m', 'pip', '--version'], capture_output=True).returncode != 0:
        run('venv', [sys.executable, '-m', 'venv', str(venv)])
    run('packages', [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', '--require-hashes',
                     '-r', str(here / 'requirements-mac.lock')])
    fetch_instant(root)
    load_instant(python, root)

    print('\nready. Local command for the mocap service:')
    print(f'"{python}" -I "{here / "server.py"}" --port {PORT} --weights-dir "{root / "weights"}" '
          f'--instanthmr-dir "{root / "InstantHMR"}" --fah-repo "{root / "FAH"}"')


if __name__ == '__main__':
    main()

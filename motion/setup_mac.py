#!/usr/bin/env python3
"""Deploys the motion service on an Apple Silicon Mac, for run_mac.sh.

usage: python3 setup_mac.py DIR [--kimodo]
Makes DIR/venv (this Python 3.12's venv with requirements-mac.lock and ARDY) and DIR/models:
ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60 and the text encoder Multilingual-kimodo. --kimodo adds Kimodo-SOMA-RP-v1.2 (1.1 GB),
for run_mac.sh with --backend both. Files already in place are kept, so a failed run can be repeated. Prints the command run_mac.sh
is started with.
"""
import argparse
import os
import sys
from pathlib import Path

KIMODO_CODE = 'https://github.com/nv-tlabs/kimodo/archive/e1c219c99b4b94ba48be1fb6a1cbc64ecee4c954.tar.gz'
KIMODO_MODEL = ('nvidia/Kimodo-SOMA-RP-v1.2', '0e3c89024d896064b6851201373f7834784a386b')


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('dir')
    p.add_argument('--kimodo', action='store_true')
    args = p.parse_args()
    here = Path(__file__).resolve().parent
    sys.path.insert(0, str(here))
    from setup_windows import ARDY_MODEL, ENCODER, fail, fetch_hf_repo, install_ardy, make_venv, run
    if sys.platform != 'darwin' or os.uname().machine != 'arm64':
        fail('this sets up an Apple Silicon Mac; on Windows use setup_windows.py')
    if sys.version_info[:2] != (3, 12):
        fail(f'requirements-mac.lock is for Python 3.12; this is {sys.version.split()[0]}')
    root = Path(args.dir).resolve()
    models = root / 'models'
    python = make_venv(root / 'venv')
    run('packages', [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', '--require-hashes',
                     '-r', str(here / 'requirements-mac.lock')])
    install_ardy(python)

    for repo, revision in (ARDY_MODEL, ENCODER):
        fetch_hf_repo(repo, revision, models / repo.split('/')[1])
    if args.kimodo:
        run('kimodo', [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', '--no-deps', KIMODO_CODE],
            env={**os.environ, 'SKIP_MOTION_CORRECTION_IN_SETUP': '1'})
        fetch_hf_repo(*KIMODO_MODEL, models / KIMODO_MODEL[0].split('/')[1])

    print('\nready. Local command for the motion service (TOKEN_FILE holds the token entered in the settings):')
    print(f'"{here / "run_mac.sh"}" "{python}" "{models}" "TOKEN_FILE" 48830' + (' --backend both' if args.kimodo else ''))


if __name__ == '__main__':
    main()

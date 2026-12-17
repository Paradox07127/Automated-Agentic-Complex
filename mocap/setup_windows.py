#!/usr/bin/env python3
"""Deploys the mocap service on a Windows PC with an NVIDIA GPU, for run_windows.bat.

usage: python setup_windows.py DIR
Makes DIR\\venv (this Python 3.12's venv with requirements-windows.lock: CUDA torch from the PyTorch index and the
packages of the instant and gemx_fah backends), DIR\\weights and DIR\\token, a new token only this user may read. An
existing venv and token are kept, so a failed run can be repeated. The InstantHMR, GEM-X and FAH code is not installed
with pip, as on a Mac; prints the command run_windows.bat is started with, which expects those checkouts in DIR.
Needs an NVIDIA driver of 580 or newer for torch's CUDA 13.2.
"""
import argparse
import os
import secrets
import subprocess
import sys
from pathlib import Path

TORCH_INDEX = 'https://download.pytorch.org/whl/cu132'
MIN_DRIVER = 580
PORT = 48840


def fail(message):
    sys.exit(f'{Path(sys.argv[0]).stem}: {message}')


def run(step, command, **kwargs):
    print(f'{step}: {" ".join(map(str, command))}', flush=True)
    if subprocess.run(command, **kwargs).returncode != 0:
        fail(f'{step} failed (see the output above)')


def check_driver():
    try:
        out = subprocess.run(['nvidia-smi', '--query-gpu=name,driver_version', '--format=csv,noheader'],
                             capture_output=True, text=True, timeout=30).stdout.strip()
    except OSError:
        fail('nvidia-smi not found: the mocap service needs an NVIDIA GPU and its driver')
    if not out:
        fail('nvidia-smi lists no GPU: the mocap service needs an NVIDIA GPU and its driver')
    name, driver = [s.strip() for s in out.splitlines()[0].split(',')]
    if int(driver.split('.')[0]) < MIN_DRIVER:
        fail(f'{name} has driver {driver}; update the NVIDIA driver to {MIN_DRIVER} or newer')
    print(f'GPU {name}, driver {driver}', flush=True)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('dir')
    args = p.parse_args()
    if sys.platform != 'win32':
        fail('this sets up Windows; on a Mac install requirements-mac.lock')
    if sys.version_info[:2] != (3, 12):
        fail(f'requirements-windows.lock is for Python 3.12; this is {sys.version.split()[0]}')
    check_driver()
    here = Path(__file__).resolve().parent
    root = Path(args.dir).resolve()
    venv = root / 'venv'
    python = venv / 'Scripts' / 'python.exe'
    weights = root / 'weights'
    token = root / 'token'

    if not python.exists():
        run('venv', [sys.executable, '-m', 'venv', str(venv)])
    run('packages', [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', '--require-hashes', '--no-deps',
                     '--extra-index-url', TORCH_INDEX, '-r', str(here / 'requirements-windows.lock')])
    weights.mkdir(exist_ok=True)
    if not token.exists():
        with open(token, 'x', encoding='utf-8') as f:
            f.write(secrets.token_urlsafe(32) + '\n')
        # The service cannot check owner or mode bits on Windows; only the installing user may read the token.
        run('token', ['icacls', str(token), '/inheritance:r', '/grant:r', f'{os.environ["USERNAME"]}:(R,W)'])

    print(f'\nready. The token for the settings is in {token}.')
    print(f'Put the weights in {weights} and the InstantHMR, GEM-X and FAH checkouts in {root}; local command for the '
          'mocap service:')
    print(f'"{here / "run_windows.bat"}" "{python}" "{weights}" "{token}" {PORT} --instanthmr-dir "{root / "InstantHMR"}" '
          f'--gemx-repo "{root / "GEM-X"}" --fah-repo "{root / "FAH"}"')


if __name__ == '__main__':
    main()

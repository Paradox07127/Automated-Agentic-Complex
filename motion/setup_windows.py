#!/usr/bin/env python3
"""Deploys the motion service on a Windows PC with an NVIDIA GPU, for run_windows.bat.

usage: python setup_windows.py DIR
Makes DIR\\venv (this Python 3.12's venv with requirements-windows.lock and ARDY) and DIR\\models:
ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60 and the text encoder Multilingual-kimodo. Files already in place are kept, so a failed
run can be repeated. Prints the command run_windows.bat is started with. Needs an NVIDIA driver of 580 or newer for torch's CUDA 13.0.
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

TORCH_INDEX = 'https://download.pytorch.org/whl/cu130'
MIN_DRIVER = 580
ARDY_CODE = 'https://github.com/nv-tlabs/ardy/archive/e706e27acc88070918308a10922b8f7174d0825e.tar.gz' \
            '#sha256=0bb84932cd51125d3f84bc807f6e89c3bacb1285f5a172a5c83382e0e672a640'
ARDY_MODEL = ('nvidia/ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60', 'e6c6804fb6b55636ad927145d74959fd46882ccd')
ENCODER = ('Iridium-193/Multilingual-kimodo', '0dae66688f6ce3d9f3d62da1ba14ee543f1d4f5f')
CHUNK = 1 << 20


def fail(message):
    sys.exit(f'{Path(sys.argv[0]).stem}: {message}')


def fetch(url, dest, sha256=None):
    """url saved at dest through dest.part, checked against sha256 when given; an existing dest is kept."""
    if dest.exists():
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + '.part')
    print(f'downloading {url}', flush=True)
    try:
        with urllib.request.urlopen(url, timeout=60) as resp, open(part, 'wb') as f:
            total, done, shown, digest = int(resp.headers.get('Content-Length') or 0), 0, 0, hashlib.sha256()
            while chunk := resp.read(CHUNK):
                f.write(chunk)
                digest.update(chunk)
                done += len(chunk)
                if total and done - shown >= total // 10:
                    shown = done
                    print(f'  {done * 100 // total}% of {total / 1e9:.2f} GB', flush=True)
    except (urllib.error.URLError, OSError) as e:
        part.unlink(missing_ok=True)
        fail(f'could not download {url}: {e}')
    if total and done != total:
        part.unlink(missing_ok=True)
        fail(f'download of {url} ended after {done} of {total} bytes')
    if sha256 and digest.hexdigest() != sha256:
        part.unlink()
        fail(f'download of {url} has sha256 {digest.hexdigest()}, not {sha256}')
    part.replace(dest)


def hf_url(repo, revision, name):
    return f'https://huggingface.co/{repo}/resolve/{revision}/{name}'


def hf_files(repo, revision):
    """{name: sha256} of the Hugging Face repo's files at revision; None for a file outside LFS, which has none."""
    try:
        with urllib.request.urlopen(f'https://huggingface.co/api/models/{repo}/revision/{revision}?blobs=true', timeout=60) as resp:
            return {s['rfilename']: s.get('lfs', {}).get('sha256') for s in json.loads(resp.read())['siblings']}
    except (urllib.error.URLError, OSError, ValueError, KeyError) as e:
        fail(f'could not list the files of {repo}: {e}')


def fetch_hf(repo, revision, name, dest):
    if not dest.exists():
        fetch(hf_url(repo, revision, name), dest, hf_files(repo, revision)[name])


def fetch_hf_repo(repo, revision, dest):
    """Every file of the Hugging Face repo at revision saved under dest; existing files are kept."""
    for name, sha256 in hf_files(repo, revision).items():
        if name != '.gitattributes':
            fetch(hf_url(repo, revision, name), dest / name, sha256)


def run(step, command, **kwargs):
    print(f'{step}: {" ".join(map(str, command))}', flush=True)
    if subprocess.run(command, **kwargs).returncode != 0:
        fail(f'{step} failed (see the output above)')


def make_venv(venv):
    """venv's python, the venv made of this Python; one whose setup was cut off is made again."""
    python = venv / ('Scripts/python.exe' if sys.platform == 'win32' else 'bin/python3')
    if not python.exists() or subprocess.run([str(python), '-m', 'pip', '--version'], capture_output=True).returncode != 0:
        run('venv', [sys.executable, '-m', 'venv', str(venv)])
    return python


def install_ardy(python):
    """ARDY alone: the lock has its dependencies, and its own pins would take numpy back below 2. Its C++ motion correction is
    only for its own post-processing, which server.py does not use."""
    run('ardy', [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', '--no-deps', ARDY_CODE],
        env={**os.environ, 'ARDY_SKIP_MOTION_CORRECTION': '1'})


def check_driver():
    try:
        done = subprocess.run(['nvidia-smi', '--query-gpu=name,driver_version', '--format=csv,noheader'],
                              capture_output=True, text=True, timeout=30)
    except OSError:
        fail('nvidia-smi not found: the service needs an NVIDIA GPU and its driver')
    if done.returncode != 0 or not done.stdout.strip():  # without a GPU it prints why instead
        fail('nvidia-smi lists no GPU: the service needs an NVIDIA GPU and its driver')
    name, driver = [s.strip() for s in done.stdout.splitlines()[0].split(',')]
    if int(driver.split('.')[0]) < MIN_DRIVER:
        fail(f'{name} has driver {driver}; update the NVIDIA driver to {MIN_DRIVER} or newer')
    print(f'GPU {name}, driver {driver}', flush=True)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('dir')
    args = p.parse_args()
    if sys.platform != 'win32':
        fail('this sets up Windows; on a Mac use setup_mac.py')
    if sys.version_info[:2] != (3, 12):
        fail(f'requirements-windows.lock is for Python 3.12; this is {sys.version.split()[0]}')
    check_driver()
    here = Path(__file__).resolve().parent
    root = Path(args.dir).resolve()
    models = root / 'models'
    python = make_venv(root / 'venv')
    run('packages', [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', '--require-hashes',
                     '--extra-index-url', TORCH_INDEX, '-r', str(here / 'requirements-windows.lock')])
    install_ardy(python)

    for repo, revision in (ARDY_MODEL, ENCODER):
        fetch_hf_repo(repo, revision, models / repo.split('/')[1])

    print('\nready. Local command for the motion service (TOKEN_FILE holds the token entered in the settings):')
    print(f'"{here / "run_windows.bat"}" "{python}" "{models}" "TOKEN_FILE" 48830')


if __name__ == '__main__':
    main()

#!/usr/bin/env python3
"""Deploys the mocap service on a Windows PC with an NVIDIA GPU, for run_windows.bat.

usage: python setup_windows.py DIR [--yes]
Lists what it downloads and asks first (not with --yes), then makes DIR\\venv (this Python 3.12's venv with requirements-windows.lock: CUDA torch from the PyTorch index and the
packages of the instant and gemx_fah backends), DIR\\InstantHMR and DIR\\weights with what the instant backend needs, then
loads its models once. What is already in place is kept, so a failed run can be repeated. Prints the command
run_windows.bat is started with. The GEM-X and FAH code and weights are not fetched; that command looks for them in DIR.
Needs an NVIDIA driver of 580 or newer for torch's CUDA 13.2.
"""
import argparse
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

REPOSITORY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY))
from motion.setup_windows import fail, fetch, fetch_hf, run  # noqa: E402

TORCH_INDEX = 'https://download.pytorch.org/whl/cu132'
MIN_DRIVER = 580
PORT = 48840
INSTANTHMR_CODE = 'https://github.com/Naturalpad-studio/InstantHMR/archive/6b187eada5cf1deac6a2eaa1a85edcad7bfba660.zip'
INSTANTHMR_MODEL = ('momolesang/InstantHMR', 'fcde80ffe1181c946ef99251484c80083e8faede')
# Their publishers give no sha256.
OTHER_MODELS = {
    'yolox_tiny.onnx': 'https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_tiny.onnx',
    'face_landmarker.task': 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
}
# torch first: its import lets onnxruntime find CUDA on Windows, as run_windows.bat's PATH does.
LOAD = """import sys, torch
sys.path.insert(0, sys.argv[1])
from mocap.backend_instant import InstantHmrBackend
backend = InstantHmrBackend(weights_dir=sys.argv[2], instanthmr_dir=sys.argv[3])
backend._ensure_loaded()
provider = backend._hmr.provider
print('the body model runs on', provider)
sys.exit(provider == 'CPUExecutionProvider')"""


def fetch_instant(root):
    """InstantHMR's code and the instant backend's weights, about 120 MB, in root."""
    code = root / 'InstantHMR'
    if not code.exists():
        archive = root / 'InstantHMR.zip'
        fetch(INSTANTHMR_CODE, archive)
        part = root / 'InstantHMR.part'
        if part.exists():
            shutil.rmtree(part)
        with zipfile.ZipFile(archive) as z:
            z.extractall(part)
        next(part.iterdir()).rename(code)
        part.rmdir()
        archive.unlink()
    elif not (code / 'instanthmr' / '__init__.py').is_file():
        fail(f'{code} is not a complete InstantHMR checkout; rename or delete it and run this again')
    weights = root / 'weights'
    for name in ('instanthmr-medium-fit1.onnx', 'mhr-body.onnx'):
        fetch_hf(*INSTANTHMR_MODEL, name, weights / name)
    for name, url in OTHER_MODELS.items():
        fetch(url, weights / name)


def load_instant(python, root):
    """Loads the models once; on a Mac, Core ML compiles them here, for over a minute, and not at the first use."""
    print('models: loading them once; the first time takes a minute or more on a Mac', flush=True)
    if subprocess.run([str(python), '-I', '-B', '-c', LOAD, str(REPOSITORY), str(root / 'weights'), str(root / 'InstantHMR')]).returncode != 0:
        fail('the models do not load, or not on the GPU (see the output above)')


def confirm(disk, needs, root, yes):
    """Lists what the setup does and needs, and ends it unless the user agrees; with yes (--yes) it does not ask."""
    if root.is_dir() and any(root.iterdir()):
        removal = 'it already holds files, so to remove the service delete only venv, InstantHMR and weights in it'
    else:
        removal = 'to remove the service, delete that folder'
    print(f"""This sets up the motion capture service.
- It downloads packages and models (from the Python package index, GitHub, Hugging Face and Google) and takes about {disk} of disk.
- It needs {needs}.
- Everything goes into {root}; {removal}.
- Video is processed on this computer only.
- The pose model (InstantHMR medium) is under the SAM License, for non-commercial use only.""", flush=True)
    if yes:
        return
    try:
        answer = input('Continue? [y/N] ')
    except EOFError:
        fail('nobody to ask; add --yes to go on without asking')
    if answer.strip().lower() not in ('y', 'yes'):
        fail('cancelled; nothing was changed')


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
    p.add_argument('--yes', action='store_true', help='do not ask before downloading')
    args = p.parse_args()
    if sys.platform != 'win32':
        fail('this sets up Windows; on a Mac use setup_mac.py')
    if sys.version_info[:2] != (3, 12):
        fail(f'requirements-windows.lock is for Python 3.12; this is {sys.version.split()[0]}')
    check_driver()
    here = REPOSITORY / 'mocap'
    root = Path(args.dir).resolve()
    confirm('4.5 GB', f'an NVIDIA GPU with driver {MIN_DRIVER} or newer', root, args.yes)
    venv = root / 'venv'
    python = venv / 'Scripts' / 'python.exe'
    weights = root / 'weights'

    # venv over an interrupted venv runs ensurepip again.
    if not python.exists() or subprocess.run([str(python), '-m', 'pip', '--version'],
                                             capture_output=True).returncode != 0:
        run('venv', [sys.executable, '-m', 'venv', str(venv)])
    run('packages', [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', '--require-hashes', '--no-deps',
                     '--extra-index-url', TORCH_INDEX, '-r', str(here / 'requirements-windows.lock')])
    fetch_instant(root)
    load_instant(python, root)

    print('\nready. Local command for the mocap service:')
    print(f'"{here / "run_windows.bat"}" "{python}" "{weights}" {PORT} --instanthmr-dir "{root / "InstantHMR"}" '
          f'--gemx-repo "{root / "GEM-X"}" --fah-repo "{root / "FAH"}"')


if __name__ == '__main__':
    main()

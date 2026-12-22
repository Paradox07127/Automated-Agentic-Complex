#!/usr/bin/env python3
"""Deploys the motion service on an Apple Silicon Mac, for run_mac.sh.

usage: python3 setup_mac.py DIR [--kimodo]
Makes DIR/venv (this Python 3.12's venv with requirements-mac.lock and ARDY) and DIR/models:
ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60, Qwen3-Embedding-0.6B with the kimodo-qwen3-0.6b adapter (the text encoder) and
Qwen3.5-2B converted to MLX 8-bit (the translator for Chinese prompts). ARDY's code and weights are the commits
setup_windows.py pins. --kimodo adds Kimodo-SOMA-RP-v1.2 (1.1 GB), for run_mac.sh with --backend both. Files already in place are kept, so a failed run can be repeated. Prints the command run_mac.sh
is started with.
"""
import argparse
import os
import shutil
import subprocess
import sys
from pathlib import Path

EMBEDDING = ('Qwen/Qwen3-Embedding-0.6B', '97b0c614be4d77ee51c0cef4e5f07c00f9eb65b3')
ADAPTER = ('ubaada/kimodo-qwen3-0.6b-adapter', '96a6b9eb31a396d2c3600e874cada0a82a0ea94d')
KIMODO_CODE = 'https://github.com/nv-tlabs/kimodo/archive/e1c219c99b4b94ba48be1fb6a1cbc64ecee4c954.tar.gz'
KIMODO_MODEL = ('nvidia/Kimodo-SOMA-RP-v1.2', '0e3c89024d896064b6851201373f7834784a386b')
TRANSLATOR = ('Qwen/Qwen3.5-2B', '15852e8c16360a2fea060d615a32b45270f8a8fc')
# Marks a translator folder this setup made for its download; only such a folder is deleted after the conversion.
DOWNLOADED = '.downloaded-by-setup'


def pip_works(python):
    try:
        return subprocess.run([str(python), '-m', 'pip', '--version'], capture_output=True).returncode == 0
    except OSError:
        return False


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('dir')
    p.add_argument('--kimodo', action='store_true')
    args = p.parse_args()
    here = Path(__file__).resolve().parent
    sys.path.insert(0, str(here))
    from setup_windows import ARDY_CODE, ARDY_MODEL, fail, fetch_hf, fetch_hf_repo, run
    if sys.platform != 'darwin' or os.uname().machine != 'arm64':
        fail('this sets up an Apple Silicon Mac; on Windows use setup_windows.py')
    if sys.version_info[:2] != (3, 12):
        fail(f'requirements-mac.lock is for Python 3.12; this is {sys.version.split()[0]}')
    root = Path(args.dir).resolve()
    models = root / 'models'
    venv = root / 'venv'
    python = venv / 'bin' / 'python3'

    # venv over an interrupted venv runs ensurepip again.
    if not python.exists() or not pip_works(python):
        run('venv', [sys.executable, '-m', 'venv', str(venv)])
    run('packages', [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', '--require-hashes',
                     '-r', str(here / 'requirements-mac.lock')])
    # requirements-mac.lock holds ARDY's dependencies; ARDY's own pins would take numpy back below 2.
    run('ardy', [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', '--no-deps', ARDY_CODE],
        env={**os.environ, 'ARDY_SKIP_MOTION_CORRECTION': '1'})

    fetch_hf_repo(*ARDY_MODEL, models / ARDY_MODEL[0].split('/')[1])
    if args.kimodo:
        run('kimodo', [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', '--no-deps', KIMODO_CODE],
            env={**os.environ, 'SKIP_MOTION_CORRECTION_IN_SETUP': '1'})
        fetch_hf_repo(*KIMODO_MODEL, models / KIMODO_MODEL[0].split('/')[1])

    fetch_hf_repo(*EMBEDDING, models / EMBEDDING[0].split('/')[1])
    for name in ('adapter.safetensors', 'config.json'):
        fetch_hf(*ADAPTER, name, models / ADAPTER[0].split('/')[1] / name)

    mlx = models / 'Qwen3.5-2B-8bit'
    if not mlx.exists():
        source = models / TRANSLATOR[0].split('/')[1]
        if not source.exists():
            source.mkdir(parents=True)
            (source / DOWNLOADED).touch()
        fetch_hf_repo(*TRANSLATOR, source)
        part = mlx.with_name(mlx.name + '.part')
        if part.exists():
            shutil.rmtree(part)
        run('translator', [str(python), '-I', '-c', 'import sys; from mlx_lm import convert; convert(sys.argv[1], sys.argv[2], '
                           'quantize=True, q_group_size=64, q_bits=8)', str(source), str(part)])
        part.rename(mlx)
        if not source.is_symlink() and (source / DOWNLOADED).is_file():
            shutil.rmtree(source)
        else:
            print(f'kept {source}: this setup did not download it and no longer needs it')

    print('\nready. Local command for the motion service (TOKEN_FILE holds the token entered in the settings):')
    print(f'"{here / "run_mac.sh"}" "{python}" "{models}" "TOKEN_FILE" 48830' + (' --backend both' if args.kimodo else ''))


if __name__ == '__main__':
    main()

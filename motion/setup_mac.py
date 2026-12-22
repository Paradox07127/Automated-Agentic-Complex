#!/usr/bin/env python3
"""Deploys the motion service on an Apple Silicon Mac, for run_mac.sh.

usage: python3 setup_mac.py DIR
Makes DIR/venv (this Python 3.12's venv with requirements-mac.lock and ARDY) and DIR/models:
ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60, Qwen3-Embedding-0.6B with the kimodo-qwen3-0.6b adapter (the text encoder) and
Qwen3.5-2B converted to MLX 8-bit (the translator for Chinese prompts). ARDY's code and weights are the commits
setup_windows.py pins. Files already in place are kept, so a failed run can be repeated. Prints the command run_mac.sh
is started with.
"""
import argparse
import os
import shutil
import sys
from pathlib import Path

EMBEDDING = ('Qwen/Qwen3-Embedding-0.6B', '97b0c614be4d77ee51c0cef4e5f07c00f9eb65b3')
ADAPTER = ('ubaada/kimodo-qwen3-0.6b-adapter', '96a6b9eb31a396d2c3600e874cada0a82a0ea94d')
TRANSLATOR = ('Qwen/Qwen3.5-2B', '15852e8c16360a2fea060d615a32b45270f8a8fc')


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('dir')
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

    if not python.exists():
        run('venv', [sys.executable, '-m', 'venv', str(venv)])
    run('packages', [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', '--require-hashes',
                     '-r', str(here / 'requirements-mac.lock')])
    # requirements-mac.lock holds ARDY's dependencies; ARDY's own pins would take numpy back below 2.
    run('ardy', [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', '--no-deps', ARDY_CODE],
        env={**os.environ, 'ARDY_SKIP_MOTION_CORRECTION': '1'})

    fetch_hf_repo(*ARDY_MODEL, models / ARDY_MODEL[0].split('/')[1])

    fetch_hf_repo(*EMBEDDING, models / EMBEDDING[0].split('/')[1])
    for name in ('adapter.safetensors', 'config.json'):
        fetch_hf(*ADAPTER, name, models / ADAPTER[0].split('/')[1] / name)

    mlx = models / 'Qwen3.5-2B-8bit'
    if not mlx.exists():
        source = models / TRANSLATOR[0].split('/')[1]
        fetch_hf_repo(*TRANSLATOR, source)
        part = mlx.with_name(mlx.name + '.part')
        if part.exists():
            shutil.rmtree(part)
        run('translator', [str(python), '-I', '-c', 'import sys; from mlx_lm import convert; convert(sys.argv[1], sys.argv[2], '
                           'quantize=True, q_group_size=64, q_bits=8)', str(source), str(part)])
        part.rename(mlx)
        shutil.rmtree(source)

    print('\nready. Local command for the motion service (TOKEN_FILE holds the token entered in the settings):')
    print(f'"{here / "run_mac.sh"}" "{python}" "{models}" "TOKEN_FILE" 48830')


if __name__ == '__main__':
    main()

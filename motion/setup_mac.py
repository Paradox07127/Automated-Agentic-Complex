#!/usr/bin/env python3
"""Deploys the motion service on an Apple Silicon Mac, for run_mac.sh.

usage: python3 setup_mac.py DIR
Makes DIR/venv (this Python 3.12's venv with requirements-mac.lock and ARDY) and DIR/models:
ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60, the Qwen3-8B projection as safetensors and Qwen3-8B converted to MLX 8-bit
(6-bit on a Mac with 16 GB or less, which run_mac.sh then finds). ARDY's code and weights and the projection are the commits
setup_windows.py pins. Files already in place are kept, so a failed run can be repeated. Prints the command run_mac.sh
is started with.
"""
import argparse
import os
import shutil
import subprocess
import sys
from pathlib import Path

QWEN = ('Qwen/Qwen3-8B', 'b968826d9c46dd6066d109eabc6255188de91218')
SMALL_MAC = 16 * 1024 ** 3


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('dir')
    args = p.parse_args()
    here = Path(__file__).resolve().parent
    sys.path.insert(0, str(here))
    from setup_windows import ARDY_CODE, ARDY_MODEL, PROJECTION, fail, fetch_hf, fetch_hf_repo, run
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

    repo, revision, name = PROJECTION
    pt = models / 'kimodo-qwen3-projection' / name
    projection = pt.with_suffix('.safetensors')
    if not projection.exists():
        fetch_hf(repo, revision, name, pt)
        part = projection.with_name(projection.name + '.part')
        run('projection', [str(python), '-I', '-c', 'import sys, torch; from safetensors.torch import save_file; '
                           'save_file(torch.load(sys.argv[1], weights_only=True), sys.argv[2])', str(pt), str(part)])
        part.replace(projection)
        pt.unlink()

    memsize = int(subprocess.run(['sysctl', '-n', 'hw.memsize'], capture_output=True, text=True, check=True).stdout)
    bits = 6 if memsize <= SMALL_MAC else 8
    mlx = models / f'Qwen3-8B-{bits}bit'
    if not mlx.exists():
        source = models / QWEN[0].split('/')[1]
        fetch_hf_repo(*QWEN, source)
        part = mlx.with_name(mlx.name + '.part')
        if part.exists():
            shutil.rmtree(part)
        run('qwen', [str(python), '-I', '-c', 'import sys; from mlx_lm import convert; convert(sys.argv[1], sys.argv[2], '
                     'quantize=True, q_group_size=64, q_bits=int(sys.argv[3]))', str(source), str(part), str(bits)])
        part.rename(mlx)
        shutil.rmtree(source)

    print('\nready. Local command for the motion service (TOKEN_FILE holds the token entered in the settings):')
    print(f'"{here / "run_mac.sh"}" "{python}" "{models}" "TOKEN_FILE" 48830')


if __name__ == '__main__':
    main()

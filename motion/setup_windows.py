#!/usr/bin/env python3
"""Deploys the motion service on a Windows PC with an NVIDIA GPU, for run_windows.bat.

usage: python setup_windows.py DIR [--quant Q4_K_M|Q6_K]
Makes DIR\\venv (this Python's venv with CUDA torch from the PyTorch index and ARDY with its dependencies) and
DIR\\models: ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60, the Qwen3-8B projection as safetensors, Qwen3-8B-<quant>.gguf and
llama.cpp's Vulkan llama-server in llama.cpp\\. Files already in place are kept, so a failed run can be repeated.
Prints the command run_windows.bat is started with. Needs an NVIDIA driver of 580 or newer for torch's CUDA 13.0.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

TORCH = ('torch==2.14.1', 'https://download.pytorch.org/whl/cu130')
MIN_DRIVER = 580
ARDY_CODE = 'https://github.com/nv-tlabs/ardy/archive/e706e27acc88070918308a10922b8f7174d0825e.tar.gz'
ARDY_MODEL = ('nvidia/ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60', 'e6c6804fb6b55636ad927145d74959fd46882ccd')
PROJECTION = ('Qian2501/kimodo-qwen3-projection', '8b1cb2c951bdf213a523c5a280f694c11a83dfa5', 'qwen3_8b_projection.pt')
GGUF = ('Qwen/Qwen3-8B-GGUF', '7c41481f57cb95916b40956ab2f0b139b296d974')
LLAMA = 'https://github.com/ggml-org/llama.cpp/releases/download/b13145/llama-b13145-bin-win-vulkan-x64.zip'
CHUNK = 1 << 20


def fail(message):
    sys.exit(f'{Path(sys.argv[0]).stem}: {message}')


def fetch(url, dest):
    """url saved at dest through dest.part; an existing dest is kept."""
    if dest.exists():
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + '.part')
    print(f'downloading {url}', flush=True)
    try:
        with urllib.request.urlopen(url, timeout=60) as resp, open(part, 'wb') as f:
            total, done, shown = int(resp.headers.get('Content-Length') or 0), 0, 0
            while chunk := resp.read(CHUNK):
                f.write(chunk)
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
    part.replace(dest)


def hf_url(repo, revision, name):
    return f'https://huggingface.co/{repo}/resolve/{revision}/{name}'


def fetch_hf_repo(repo, revision, dest):
    """Every file of the Hugging Face repo at revision saved under dest; existing files are kept."""
    try:
        with urllib.request.urlopen(f'https://huggingface.co/api/models/{repo}/revision/{revision}', timeout=60) as resp:
            names = [s['rfilename'] for s in json.loads(resp.read())['siblings']]
    except (urllib.error.URLError, OSError, ValueError, KeyError) as e:
        fail(f'could not list the files of {repo}: {e}')
    for name in names:
        if name != '.gitattributes':
            fetch(hf_url(repo, revision, name), dest / name)


def run(step, command, **kwargs):
    print(f'{step}: {" ".join(map(str, command))}', flush=True)
    if subprocess.run(command, **kwargs).returncode != 0:
        fail(f'{step} failed (see the output above)')


def check_driver():
    try:
        out = subprocess.run(['nvidia-smi', '--query-gpu=name,driver_version', '--format=csv,noheader'],
                             capture_output=True, text=True, timeout=30).stdout.strip()
    except OSError:
        fail('nvidia-smi not found: the motion service needs an NVIDIA GPU and its driver')
    if not out:
        fail('nvidia-smi lists no GPU: the motion service needs an NVIDIA GPU and its driver')
    name, driver = [s.strip() for s in out.splitlines()[0].split(',')]
    if int(driver.split('.')[0]) < MIN_DRIVER:
        fail(f'{name} has driver {driver}; update the NVIDIA driver to {MIN_DRIVER} or newer')
    print(f'GPU {name}, driver {driver}', flush=True)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('dir')
    p.add_argument('--quant', choices=('Q4_K_M', 'Q6_K'), default='Q4_K_M')
    args = p.parse_args()
    if sys.platform != 'win32':
        fail('this sets up Windows; on a Mac use setup_mac.py')
    check_driver()
    root = Path(args.dir).resolve()
    models = root / 'models'
    venv = root / 'venv'
    python = venv / 'Scripts' / 'python.exe'

    if not python.exists():
        run('venv', [sys.executable, '-m', 'venv', str(venv)])
    run('torch', [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', TORCH[0], '--index-url', TORCH[1]])
    # ARDY's C++ motion correction is only for its own post-processing, which server.py does not use.
    run('ardy', [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', ARDY_CODE],
        env={**os.environ, 'ARDY_SKIP_MOTION_CORRECTION': '1'})

    fetch_hf_repo(*ARDY_MODEL, models / ARDY_MODEL[0].split('/')[1])

    repo, revision, name = PROJECTION
    pt = models / 'kimodo-qwen3-projection' / name
    projection = pt.with_suffix('.safetensors')
    if not projection.exists():
        fetch(hf_url(repo, revision, name), pt)
        run('projection', [str(python), '-I', '-c', 'import sys, torch; from safetensors.torch import save_file; '
                           'save_file(torch.load(sys.argv[1], weights_only=True), sys.argv[2])', str(pt), str(projection)])
        pt.unlink()

    fetch(hf_url(*GGUF, f'Qwen3-8B-{args.quant}.gguf'), models / f'Qwen3-8B-{args.quant}.gguf')

    server = models / 'llama.cpp' / 'llama-server.exe'
    if not server.exists():
        archive = models / LLAMA.rsplit('/', 1)[1]
        fetch(LLAMA, archive)
        with zipfile.ZipFile(archive) as z:
            z.extractall(server.parent)
        archive.unlink()
        if not server.exists():
            shutil.rmtree(server.parent)
            fail(f'{LLAMA} has no llama-server.exe at its top level')

    bat = Path(__file__).resolve().parent / 'run_windows.bat'
    extra = '' if args.quant == 'Q4_K_M' else f' --text-model "{models / f"Qwen3-8B-{args.quant}.gguf"}"'
    print('\nready. Local command for the motion service (TOKEN_FILE holds the token entered in the settings):')
    print(f'"{bat}" "{python}" "{models}" "TOKEN_FILE" 48830{extra}')


if __name__ == '__main__':
    main()

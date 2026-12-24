#!/usr/bin/env python3
"""Build the service.mocap component the app installs for video motion capture, on the machine it is for: an Apple Silicon Mac,
or a Windows PC with an NVIDIA GPU. It uploads nothing.

usage: python3 -I build_mocap_component.py --version 1.0 --out DIR
Writes DIR/service.mocap-<version>-<platform>.tar.gz and its index entry, DIR/service.mocap-<platform>.json.
The models are loaded and run once on a blank picture; a build that does not run on the GPU fails. Downloads stay in DIR/work.
"""
import argparse
import hashlib
import os
from pathlib import Path
from platform import machine
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT), str(ROOT / 'tools/release')]
from component_index import archive_name, write_archive  # noqa: E402
from component_manifest import write_component  # noqa: E402
from mocap.setup_windows import (INSTANTHMR_CODE, INSTANTHMR_MODEL, OTHER_MODELS, TORCH_INDEX, check_driver, fail,  # noqa: E402
                                 fetch, fetch_instant, run)
# Last on the path: agentd has packages of its own named mocap and motion.
sys.path.append(str(ROOT / 'agent/agentd'))
from infra.platform import child_environment  # noqa: E402

ID = 'service.mocap'
WEIGHTS = ('instanthmr-medium-fit1.onnx', 'mhr-body.onnx', *OTHER_MODELS)
# python-build-standalone's CPython 3.12.16, which the locks are for; the sha256 are the release's.
BUILDS = 'https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.12.16%2B20261215-'
PYTHON = {
    'macos-arm64': ('aarch64-apple-darwin', '608715a9847420a9928bdf8d2fb8138b85fdd688880a5f957c25513160597255'),
    'windows-x64': ('x86_64-pc-windows-msvc', '51ce1061f62891598a63d3adefd55d4e6381ac82f2d2dbc7fe352511789831da'),
}
# Where the payload has its Python and that Python's packages.
PYTHON_PATH = {'macos-arm64': 'python/bin/python3.12', 'windows-x64': 'python/python.exe'}
SITE_PACKAGES = {'macos-arm64': 'python/lib/python3.12/site-packages', 'windows-x64': 'python/Lib/site-packages'}
STDLIB_UNUSED = ('ensurepip', 'idlelib', 'lib2to3', 'pydoc_data', 'test', 'tkinter', 'turtledemo')
PYTHON_UNUSED = ('include', 'share', 'Scripts', 'libs', 'tcl', 'lib/pkgconfig', 'lib/tcl9.0', 'lib/tk9.0')
# The CUDA libraries onnxruntime loads: only BLAS and cuDNN of those in the torch wheel.
CUDA = ('cublas64_', 'cublasLt64_', 'cudnn')
NOTICE = """The motion capture component of Agentic Complex.

InstantHMR/ (code)                          Apache License 2.0, InstantHMR/LICENSE
weights/instanthmr-medium-fit1.onnx         SAM License, InstantHMR/LICENSE-SAM; for non-commercial use only
weights/mhr-body.onnx                       SAM License, InstantHMR/LICENSE-SAM
weights/yolox_tiny.onnx                     YOLOX, Apache License 2.0
weights/face_landmarker.task                MediaPipe, Apache License 2.0
python/                                     Python Software Foundation License; each package's license is in its *.dist-info
cuda/ (Windows only)                        NVIDIA CUDA Toolkit and cuDNN, https://docs.nvidia.com/cuda/eula/
"""
LOAD = """import sys
import numpy as np
sys.path.insert(0, sys.argv[1])
from mocap.backend_instant import InstantHmrBackend
backend = InstantHmrBackend(weights_dir=sys.argv[2], instanthmr_dir=sys.argv[3])
backend._ensure_loaded()
print('the body model runs on', backend._hmr.provider)
if backend._hmr.provider == 'CPUExecutionProvider':
    sys.exit(1)
frame = np.zeros((480, 640, 3), np.uint8)
backend._detect_person(frame, None, np.array([0, 0, 640, 480]), lambda box: 1.0)
backend._frame_joints(frame, np.array([0.3, 0.1, 0.7, 0.9]), backend._pose_filter_cls('one-euro'), 0.0)
backend._face_tracker._load()
sys.exit(backend._face_tracker.landmarker is None)"""


def pinned(work, name, *pins):
    return work / f'{name}-{hashlib.sha256(repr(pins).encode()).hexdigest()[:12]}'


def stage_python(payload, work, platform, *installs):
    """The payload's Python with the packages of installs, each (step, pip install's arguments, environment besides)."""
    triple, sha256 = PYTHON[platform]
    archive = work / f'{triple}-{sha256[:12]}.tar.gz'
    fetch(f'{BUILDS}{triple}-install_only_stripped.tar.gz', archive, sha256)
    with tarfile.open(archive) as tar:
        tar.extractall(payload, filter='data')
    home, python, packages = payload / 'python', payload / PYTHON_PATH[platform], payload / SITE_PACKAGES[platform]
    for step, arguments, environment in installs:
        run(step, [python, '-I', '-m', 'pip', 'install', '--disable-pip-version-check', *arguments], env={**os.environ, **environment})
    unused = [*(home / name for name in PYTHON_UNUSED), *(packages.parent / name for name in STDLIB_UNUSED), *packages.glob('pip*')]
    if platform != 'windows-x64':
        # pip's launchers and the packages' scripts, whose first line names this build's directory.
        unused += [path for path in (home / 'bin').iterdir() if path.name != 'python3.12']
    for path in unused:
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink(missing_ok=True)
    # The archive takes no links; bin/'s are other names of python3.12.
    for path in home.rglob('*'):
        if path.is_symlink():
            path.unlink()
    return python


def stage_cuda(payload, work):
    lock = (ROOT / 'mocap/requirements-windows.lock').read_text(encoding='utf-8')
    entry = lock[lock.index('\ntorch==') + 1:]
    entry = entry[:entry.index('\n    # via')] + '\n'
    wheels = pinned(work, 'torch', entry)
    requirements = work / 'torch.txt'
    requirements.write_text(entry, encoding='utf-8')
    if not list(wheels.glob('torch-*.whl')):
        run('cuda', [sys.executable, '-m', 'pip', 'download', '--disable-pip-version-check', '--no-deps', '--require-hashes',
                     '--only-binary=:all:', '--python-version', '3.12', '--platform', 'win_amd64',
                     '--index-url', TORCH_INDEX, '-r', requirements, '-d', wheels])
    (payload / 'cuda').mkdir()
    with zipfile.ZipFile(next(wheels.glob('torch-*.whl'))) as wheel:
        for name in wheel.namelist():
            if name.startswith('torch/lib/') and name.endswith('.dll') and Path(name).name.startswith(CUDA):
                (payload / 'cuda' / Path(name).name).write_bytes(wheel.read(name))


def build(id, doc, title, description, stage):
    """The command line, described by doc, that builds the component id. stage(payload, trial, work, platform) fills payload,
    tries it in trial, an empty directory, and returns the entry's files; work keeps downloads for the next build."""
    p = argparse.ArgumentParser(description=doc, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--version', required=True)
    p.add_argument('--out', type=Path, required=True)
    args = p.parse_args()
    platform = {('darwin', 'arm64'): 'macos-arm64', ('win32', 'AMD64'): 'windows-x64'}.get((sys.platform, machine()))
    if platform is None:
        fail(f'this builds on an Apple Silicon Mac or an x64 Windows PC, not {sys.platform} on {machine()}')
    if platform == 'windows-x64':
        check_driver()
    out = args.out.resolve()
    work = out / 'work'
    work.mkdir(parents=True, exist_ok=True)
    scratch = Path(tempfile.mkdtemp(prefix='run-', dir=work))
    try:
        component, trial = scratch / 'component', scratch / 'trial'
        payload = component / 'payload'
        payload.mkdir(parents=True)
        trial.mkdir()
        files = stage(payload, trial, work, platform)
        write_component(payload, id, args.version, {'python': PYTHON_PATH[platform]}, {}, {}, platform=platform, files=files)
        print('packing', flush=True)
        entry = write_archive(component, out, 'engine', title, description, files)
    finally:
        shutil.rmtree(scratch)
    archive = out / archive_name(entry)
    print(f'{archive}: {archive.stat().st_size / 1e6:.0f} MB, {entry["bytes"] / 1e6:.0f} MB to download in all', flush=True)


def stage(payload, trial, work, platform):
    lock = ROOT / 'mocap' / f'requirements-instant-{"windows" if platform == "windows-x64" else "mac"}.lock'
    python = stage_python(payload, work, platform, ('packages', ['--require-hashes', '--no-deps', '-r', lock], {}))
    (trial / 'tmp').mkdir()
    env = child_environment(trial / 'tmp')
    if platform == 'windows-x64':
        stage_cuda(payload, work)
        env['PATH'] = str(payload / 'cuda') + os.pathsep + env['PATH']
    instant = pinned(work, 'instant', INSTANTHMR_CODE, INSTANTHMR_MODEL, OTHER_MODELS)
    fetch_instant(instant)
    (payload / 'InstantHMR').mkdir()
    for name in ('instanthmr', 'LICENSE', 'LICENSE-SAM'):
        source = instant / 'InstantHMR' / name
        (shutil.copytree if source.is_dir() else shutil.copy2)(source, payload / 'InstantHMR' / name)
    (payload / 'weights').mkdir()
    for name in WEIGHTS:
        shutil.copy2(instant / 'weights' / name, payload / 'weights' / name)
    (payload / 'licenses').mkdir()
    (payload / 'licenses/NOTICE.txt').write_text(NOTICE, encoding='utf-8')

    # In a copy of the weights: Core ML leaves its compiled models beside them, which another Mac compiles for itself.
    shutil.copytree(payload / 'weights', trial / 'weights')
    if subprocess.run([python, '-I', '-B', '-c', LOAD, ROOT, trial / 'weights', payload / 'InstantHMR'], env=env).returncode != 0:
        fail('the models or face tracking do not load or run, or not on the GPU (see the output above)')
    return ()


def main():
    build(ID, __doc__, 'Motion capture service', 'Reads body, finger and face motion from video on this machine.', stage)


if __name__ == '__main__':
    main()

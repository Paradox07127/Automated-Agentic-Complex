#!/usr/bin/env python3
"""Build the service.mocap component the app installs for video motion capture, on the machine it is for: an Apple Silicon Mac,
or a Windows PC with an NVIDIA GPU. It uploads nothing.

usage: python3 -I build_mocap_component.py --version 1.0 --out DIR
Writes DIR/service.mocap-<version>-<platform>.tar.gz and its entry for component_index.py, DIR/service.mocap-<platform>.json.
The payload has python/ (a standalone CPython 3.12 with mocap/requirements-instant-*.lock), InstantHMR/, weights/, licenses/
and, on Windows, cuda/. Its models and face tracking are loaded and run once on a blank picture, in the installed service's
environment, and a build whose models do not run on the GPU fails. Downloads are kept in DIR/work under names of their pins, so a
failed run can be repeated.
"""
import argparse
import hashlib
import json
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
from component_index import archive_name  # noqa: E402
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
# What the service never imports, under the standard library's directory and under python/.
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
    """work/name-<digest of pins>: a cache that a build of other pins does not take."""
    return work / f'{name}-{hashlib.sha256(repr(pins).encode()).hexdigest()[:12]}'


def stage_python(payload, work, platform):
    """payload/python with the locked packages; returns its executable."""
    triple, sha256 = PYTHON[platform]
    archive = work / f'{triple}-{sha256[:12]}.tar.gz'
    fetch(f'{BUILDS}{triple}-install_only_stripped.tar.gz', archive, sha256)
    with tarfile.open(archive) as tar:
        tar.extractall(payload, filter='data')
    home, windows = payload / 'python', platform == 'windows-x64'
    python = home / ('python.exe' if windows else 'bin/python3.12')
    lock = ROOT / 'mocap' / f'requirements-instant-{"windows" if windows else "mac"}.lock'
    run('packages', [python, '-I', '-m', 'pip', 'install', '--disable-pip-version-check', '--require-hashes', '--no-deps', '-r', lock])
    stdlib = home / ('Lib' if windows else 'lib/python3.12')
    unused = [*(home / name for name in PYTHON_UNUSED), *(stdlib / name for name in STDLIB_UNUSED),
              *(stdlib / 'site-packages').glob('pip*')]
    if not windows:
        # pip's launchers and the packages' scripts, whose first line names this build's directory.
        unused += [path for path in (home / 'bin').iterdir() if path.name != 'python3.12']
    for path in unused:
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink(missing_ok=True)
    # agentd's component store unpacks no links; bin/'s are other names of python3.12.
    for path in home.rglob('*'):
        if path.is_symlink():
            path.unlink()
    return python


def stage_cuda(payload, work):
    """payload/cuda from the torch wheel of mocap/requirements-windows.lock."""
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


def pack(component, archive):
    """component's files in archive under component/, without the packing user's name; archive is replaced only once whole.
    Returns its sha256 and the bytes of the files in it."""
    files = 0

    def plain(info):
        nonlocal files
        info.uid = info.gid = 0
        info.uname = info.gname = ''
        files += info.size if info.isfile() else 0
        return info
    part = archive.with_name(archive.name + '.part')
    with tarfile.open(part, 'w:gz') as tar:
        tar.add(component, 'component', filter=plain)
    with open(part, 'rb') as f:
        sha256 = hashlib.file_digest(f, 'sha256').hexdigest()
    os.replace(part, archive)
    return sha256, files


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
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
    # This run's own directory, removed whole: out and work may hold other files.
    scratch = Path(tempfile.mkdtemp(prefix='run-', dir=work))
    try:
        component, trial = scratch / 'component', scratch / 'trial'
        payload = component / 'payload'
        payload.mkdir(parents=True)

        python = stage_python(payload, work, platform)
        (trial / 'tmp').mkdir(parents=True)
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

        manifest = write_component(payload, ID, args.version, {'python': python.relative_to(payload).as_posix()}, {}, {}, platform=platform)
        archive, entry_file = out / archive_name(manifest), out / f'{ID}-{platform}.json'
        print(f'packing {manifest["bytes"] / 1e6:.0f} MB', flush=True)
        # The old entry names the archive replaced now.
        entry_file.unlink(missing_ok=True)
        sha256, installed = pack(component, archive)
        entry = {'id': ID, 'version': args.version, 'platform': platform, 'kind': 'engine', 'title': 'Motion capture service',
                 'description': 'Reads body, finger and face motion from video on this machine.', 'sha256': sha256,
                 'bytes': archive.stat().st_size, 'installed_bytes': installed, 'requires': {}, 'publisher': 'Agentic Complex'}
        part = entry_file.with_name(entry_file.name + '.part')
        part.write_text(json.dumps(entry, indent=2) + '\n', encoding='utf-8')
        os.replace(part, entry_file)
    finally:
        shutil.rmtree(scratch)
    print(f'{archive}: {entry["bytes"] / 1e6:.0f} MB', flush=True)


if __name__ == '__main__':
    main()

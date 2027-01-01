#!/usr/bin/env python3
"""Build the service.mocap component the app installs for video motion capture, on the machine it is for: an Apple Silicon Mac,
or a Windows PC with an NVIDIA GPU. It uploads nothing.

usage: python3 -I build_mocap_component.py --version 1.0 --out DIR
Writes DIR/service.mocap-<version>-<platform>.tar.gz and its index entry, DIR/service.mocap-<platform>.json.
The archive holds Python, the wheels that have to be built, the body model as trim_body_model.py leaves it and component_setup.py;
the entry lists the other wheels and models, which the app downloads from their publishers. The build installs its own entry as the
app does and runs the models once on a blank picture; one that does not run on the GPU fails. Downloads stay in DIR/work.
"""
import argparse
import hashlib
import json
import logging
import os
from pathlib import Path
from platform import machine
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
from urllib.parse import unquote
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT), str(ROOT / 'tools/release')]
from component_index import archive_name, write_archive  # noqa: E402
from component_manifest import write_component  # noqa: E402
from mocap.setup_windows import (INSTANTHMR_CODE, INSTANTHMR_MODEL, OTHER_MODELS, check_driver, fail, fetch,  # noqa: E402
                                 fetch_instant, run)
from motion.setup_windows import hf_url, make_venv  # noqa: E402
# Last on the path: agentd has packages of its own named mocap and motion.
sys.path.append(str(ROOT / 'agent/agentd'))
from components.store import Store  # noqa: E402
from infra.platform import child_environment  # noqa: E402

ID = 'service.mocap'
WEIGHTS = {'instanthmr-medium-fit1.onnx': hf_url(*INSTANTHMR_MODEL, 'instanthmr-medium-fit1.onnx'), **OTHER_MODELS}
BODY_MODEL = 'mhr-body.onnx'
# python-build-standalone's CPython 3.12.16, which the locks are for; the sha256 are the release's.
BUILDS = 'https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.12.16%2B20261215-'
PYTHON = {
    'macos-arm64': ('aarch64-apple-darwin', '608715a9847420a9928bdf8d2fb8138b85fdd688880a5f957c25513160597255'),
    'windows-x64': ('x86_64-pc-windows-msvc', '51ce1061f62891598a63d3adefd55d4e6381ac82f2d2dbc7fe352511789831da'),
}
# Where the payload has its Python and that Python's packages.
PYTHON_PATH = {'macos-arm64': 'python/bin/python3.12', 'windows-x64': 'python/python.exe'}
SITE_PACKAGES = {'macos-arm64': 'python/lib/python3.12/site-packages', 'windows-x64': 'python/Lib/site-packages'}
# The system pip picks wheels for: the oldest the app runs on (package_app.py), and not this Mac's.
PIP_PLATFORM = {'macos-arm64': ['--platform', 'macosx_15_0_arm64'], 'windows-x64': []}
STDLIB_UNUSED = ('ensurepip', 'idlelib', 'lib2to3', 'pydoc_data', 'test', 'tkinter', 'turtledemo')
PYTHON_UNUSED = ('include', 'share', 'Scripts', 'libs', 'tcl', 'lib/pkgconfig', 'lib/tcl9.0', 'lib/tk9.0')
NOTICE = """The motion capture component of Agentic Complex.

InstantHMR/ (code)                          Apache License 2.0, InstantHMR/LICENSE
weights/instanthmr-medium-fit1.onnx         SAM License, InstantHMR/LICENSE-SAM; for non-commercial use only
weights/mhr-body.onnx                       SAM License, InstantHMR/LICENSE-SAM; changed: without the mesh, only what the joints need
weights/yolox_tiny.onnx                     YOLOX, Apache License 2.0
weights/face_landmarker.task                MediaPipe, Apache License 2.0
python/                                     Python Software Foundation License; each package's license is in its *.dist-info
cuda/ (Windows only)                        NVIDIA CUDA Toolkit and cuDNN, https://docs.nvidia.com/cuda/eula/
"""
LOAD = """import sys
import numpy as np
sys.path.insert(0, sys.argv[1])
from mocap.backend_instant import InstantHmrBackend, TimedFit
backend = InstantHmrBackend(weights_dir=sys.argv[2], instanthmr_dir=sys.argv[3])
backend._ensure_loaded()
print('the body model runs on', backend._hmr.provider)
if 'CPUExecutionProvider' in (backend._hmr.provider, backend._det.get_providers()[0]):
    sys.exit(1)
frame = np.zeros((480, 640, 3), np.uint8)
backend._detect_person(frame, None, np.array([0, 0, 640, 480]), lambda box: 1.0)
pose, *_ = backend._frame_pose(frame, np.array([0.3, 0.1, 0.7, 0.9]), TimedFit(), 0.0)
backend._joints(*pose)
backend._face_model.load()
sys.exit(not backend.face_ready)"""


def pinned(work, name, *pins):
    return work / f'{name}-{hashlib.sha256(repr(pins).encode()).hexdigest()[:12]}'


def listed(name, url, path):
    """(what the app downloads from url to payload/name, as the entry has it; path, this build's copy)"""
    with open(path, 'rb') as file:
        sha256 = hashlib.file_digest(file, 'sha256').hexdigest()
    return {'name': name, 'url': url, 'sha256': sha256, 'bytes': path.stat().st_size}, path


def stage_python(payload, work, platform, *packages):
    """The payload's Python, and setup/ with the wheels of packages, each (step, pip's arguments, environment besides), that their
    publishers have none of; returns the others, listed()."""
    triple, sha256 = PYTHON[platform]
    archive = work / f'{triple}-{sha256[:12]}.tar.gz'
    fetch(f'{BUILDS}{triple}-install_only_stripped.tar.gz', archive, sha256)
    with tarfile.open(archive) as tar:
        tar.extractall(payload, filter='data')
    home, python, site = payload / 'python', payload / PYTHON_PATH[platform], payload / SITE_PACKAGES[platform]
    (payload / 'setup/wheels').mkdir(parents=True)
    shutil.copy2(ROOT / 'tools/release/component_setup.py', payload / 'setup/setup.py')
    files, got, report = [], payload.parent.with_name('packages'), payload.parent.with_name('report.json')
    for step, arguments, environment in packages:
        pip = {**os.environ, 'PIP_CONFIG_FILE': os.devnull, 'PIP_CACHE_DIR': str(work / 'pip-cache'), **environment}
        common = ['--disable-pip-version-check', '--no-deps', *PIP_PLATFORM[platform], *arguments]
        run(step, [python, '-I', '-m', 'pip', 'download', '--dest', got / step, *common], env=pip)
        run(step, [python, '-I', '-m', 'pip', 'install', '--dry-run', '--ignore-installed', '--quiet', '--report', report, *common], env=pip)
        urls = [item['download_info']['url'] for item in json.loads(report.read_text(encoding='utf-8'))['install']]
        urls = {unquote(url.rpartition('/')[2]): url for url in urls}
        for path in sorted((got / step).iterdir()):
            if path.suffix == '.whl':
                # agentd's index takes no '+' in a name.
                files.append(listed(f'setup/wheels/{path.name.replace("+", "_")}', urls[path.name], path))
            else:
                run(step, [python, '-I', '-m', 'pip', 'wheel', '--disable-pip-version-check', '--no-deps', '--wheel-dir',
                           payload / 'setup/wheels', path], env=pip)
    unused = [*(home / name for name in PYTHON_UNUSED), *(site.parent / name for name in STDLIB_UNUSED), *site.glob('pip*')]
    if platform != 'windows-x64':
        unused += [path for path in (home / 'bin').iterdir() if path.name != 'python3.12']  # pip's launchers
    for path in unused:
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink(missing_ok=True)
    # The archive takes no links; bin/'s are other names of python3.12.
    for path in home.rglob('*'):
        if path.is_symlink():
            path.unlink()
    return files


class Copies:
    """The opener of a Store that reads this build's copies in place of what an entry's urls hold."""

    def __init__(self, paths):
        self.paths = paths

    def open(self, request, timeout):
        return urllib.request.urlopen(self.paths[request.full_url].as_uri(), timeout=timeout)


def install(entry, paths, root):
    """entry installed under root by agentd's own store, which runs its setup; paths: {url: this build's copy}."""
    ended = threading.Event()
    store = Store(root, opener=Copies(paths), on_end=lambda id, changed: ended.set())
    store.install(entry)
    ended.wait()
    if store.jobs()[0]['state'] != 'done':
        fail(f'the component does not install: {store.jobs()[0]["reason"]} (see the output above)')
    return store.payload(entry['id'])


def build(id, doc, title, description, stage, trial, requires={}):
    """The command line, described by doc, that builds the component id. stage(payload, work, platform) fills payload and returns the
    entry's files, listed(); work keeps downloads for the next build. trial(payload, env, platform) fails unless the installed payload
    works, whose Python runs with env. requires: what it needs of the app besides running its setup.py."""
    p = argparse.ArgumentParser(description=doc, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--version', required=True)
    p.add_argument('--out', type=Path, required=True)
    args = p.parse_args()
    logging.basicConfig(level=logging.INFO, format='%(message)s')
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
        payload = scratch / 'component/payload'
        payload.mkdir(parents=True)
        files = stage(payload, work, platform)
        # An app whose store runs no setup.py is not offered it.
        write_component(payload, id, args.version, {'python': PYTHON_PATH[platform]}, {}, {'component-setup': '1', **requires}, platform=platform)
        print('packing', flush=True)
        entry = write_archive(payload.parent, scratch / 'packed', 'engine', title, description, [file for file, _ in files])
        name, url = archive_name(entry), 'https://build.invalid/component.tar.gz'
        installed = install({**entry, 'url': url}, {url: scratch / 'packed' / name, **{file['url']: path for file, path in files}},
                            scratch / 'installed')
        entry['installed_bytes'] = json.loads((installed.parent / 'component.json').read_text(encoding='utf-8'))['bytes']
        (scratch / 'tmp').mkdir()
        trial(installed, child_environment(scratch / 'tmp'), platform)
        entry_file = out / f'{id}-{platform}.json'
        (scratch / 'entry.json').write_text(json.dumps(entry, indent=2) + '\n', encoding='utf-8')
        entry_file.unlink(missing_ok=True)  # there is none beside another build's archive
        os.replace(scratch / 'packed' / name, out / name)
        os.replace(scratch / 'entry.json', entry_file)
    finally:
        shutil.rmtree(scratch)
    print(f'{out / name}: {entry["archive_bytes"] / 1e6:.0f} MB, {entry["bytes"] / 1e6:.0f} MB to download in all, '
          f'{entry["installed_bytes"] / 1e6:.0f} MB installed', flush=True)


def trim_body(source, dest, work):
    lock = ROOT / 'tools/release/requirements-onnx.lock'
    python = make_venv(pinned(work, 'onnx', lock.read_text(encoding='utf-8')))
    run('onnx', [python, '-I', '-m', 'pip', 'install', '--disable-pip-version-check', '--require-hashes', '-r', lock])
    run('trim', [python, '-I', ROOT / 'tools/release/trim_body_model.py', source, dest])


def stage(payload, work, platform):
    names = ('instant-windows', 'cuda-windows') if platform == 'windows-x64' else ('instant-mac',)
    locks = [part for name in names for part in ('-r', ROOT / f'mocap/requirements-{name}.lock')]
    files = stage_python(payload, work, platform, ('packages', ['--require-hashes', *locks], {}))
    instant = pinned(work, 'instant', INSTANTHMR_CODE, INSTANTHMR_MODEL, OTHER_MODELS)
    fetch_instant(instant)
    (payload / 'InstantHMR').mkdir()
    for name in ('instanthmr', 'LICENSE', 'LICENSE-SAM'):
        source = instant / 'InstantHMR' / name
        (shutil.copytree if source.is_dir() else shutil.copy2)(source, payload / 'InstantHMR' / name)
    (payload / 'licenses').mkdir()
    (payload / 'licenses/NOTICE.txt').write_text(NOTICE, encoding='utf-8')
    (payload / 'weights').mkdir()
    trim_body(instant / 'weights' / BODY_MODEL, payload / 'weights' / BODY_MODEL, work)
    return files + [listed(f'weights/{name}', url, instant / 'weights' / name) for name, url in WEIGHTS.items()]


def trial(payload, env, platform):
    if platform == 'windows-x64':
        env['PATH'] = str(payload / 'cuda') + os.pathsep + env['PATH']
    if subprocess.run([payload / PYTHON_PATH[platform], '-I', '-B', '-c', LOAD, ROOT, payload / 'weights', payload / 'InstantHMR'],
                      env=env).returncode != 0:
        fail('the models or face tracking do not load or run, or not on the GPU (see the output above)')


def main():
    build(ID, __doc__, 'Motion capture service', 'Reads body, finger and face motion from video on this machine.', stage, trial,
          {'mocap-websockets': '17'})


if __name__ == '__main__':
    main()

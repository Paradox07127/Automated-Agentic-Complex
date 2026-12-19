#!/usr/bin/env python3
"""Build the voice frontend's wheels that PyPI has only as sdists, from the sdists app/packaging/voice-frontend-wheels.lock.json
pins, for this host's platform.

Run it with the bundled runtime's CPython 3.12 (agent/.venv's base on macOS, the host's python.exe on Windows); it needs the
network for the sdists and the build requirements. Each sdist is hash-checked, unpacked at a fixed path under --output and
built by pip without build isolation in a venv holding only app/packaging/requirements-voice-wheel-build.lock, with
SOURCE_DATE_EPOCH fixed. Every wheel must have the sha256 the lock pins. Prints one JSON line: per wheel its file, sha256 and the
toolchain it was built with. --output defaults to .local/cache/voice-frontend-wheels/<platform>, where harness_runtime.py looks.
"""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parent))
from harness_runtime import HOST, LAYOUT, ROOT, VOICE_WHEELS, sha, voice_wheels

BUILD_LOCK = 'app/packaging/requirements-voice-wheel-build.lock'
# The earliest time a zip entry can hold; every file in a wheel gets it.
SOURCE_DATE_EPOCH = '315532800'
VERSIONS = ('import json, platform; from importlib.metadata import version; '
            'print(json.dumps(dict(python=platform.python_version(), setuptools=version("setuptools"), cython=version("cython"))))')


def toolchain(python, source, platform=HOST):
    """What built the wheel in source: Python and setuptools, and where CMake ran, Cython, CMake, the C compiler and on
    macOS the SDK."""
    found = json.loads(subprocess.check_output([str(python), '-I', '-c', VERSIONS], text=True, encoding='utf-8', errors='replace'))
    compilers = sorted(source.glob('**/CMakeFiles/*/CMakeCCompiler.cmake'))
    if not compilers:
        del found['cython']
        return found
    text = compilers[0].read_text(encoding='utf-8')
    field = lambda name: re.search(rf'set\({name} "([^"]*)"\)', text)[1]
    found |= dict(cmake=compilers[0].parent.name, compiler=field('CMAKE_C_COMPILER_ID') + ' ' + field('CMAKE_C_COMPILER_VERSION'))
    if platform == 'darwin-arm64':
        found['sdk'] = subprocess.check_output(['/usr/bin/xcrun', '--show-sdk-version'], text=True, encoding='utf-8', errors='replace').strip()
    return found


def build(output, python=sys.executable, root=ROOT, platform=HOST):
    """Build every wheel of voice_wheels(root, platform) into output; return each one's name, file, sha256 and toolchain.
    Raises ValueError, after building them all, when one differs from its pin."""
    output = Path(output).resolve(); work = output / '.build'
    if work.exists(): shutil.rmtree(work)
    work.mkdir(parents=True)
    subprocess.run([str(python), '-I', '-m', 'venv', str(work / 'venv')], check=True, timeout=120)
    venv = work / 'venv' / LAYOUT[platform]['venv_python']
    subprocess.run([str(venv), '-I', '-m', 'pip', '--isolated', 'install', '--require-hashes', '--only-binary=:all:',
                    '--no-cache-dir', '--disable-pip-version-check', '--index-url', 'https://pypi.org/simple', '-r', str(Path(root) / BUILD_LOCK)],
                   check=True, timeout=600)
    # pyopenjtalk's setup.py runs the venv's cmake from PATH.
    env = dict(os.environ, SOURCE_DATE_EPOCH=SOURCE_DATE_EPOCH, PATH=str(venv.parent) + os.pathsep + os.environ['PATH'])
    # cl.exe and link.exe read CL and _LINK_ themselves; /Brepro leaves the time stamps out of objects and the .pyd.
    if platform.startswith('win32'): env |= dict(CL='/Brepro', _LINK_='/Brepro')
    # Python's CFLAGS hold -g: -S keeps the debug map, which names each object file by its path here, out of the .so.
    else: env['LDFLAGS'] = '-Wl,-S'
    built = []
    for entry in voice_wheels(root, platform):
        sdist = output / '.sdist' / entry['sdist']['url'].rsplit('/', 1)[1]
        if not sdist.is_file() or sha(sdist) != entry['sdist']['sha256']:
            sdist.parent.mkdir(exist_ok=True)
            with urllib.request.urlopen(entry['sdist']['url'], timeout=60) as response, sdist.open('wb') as out:
                shutil.copyfileobj(response, out)
            if sha(sdist) != entry['sdist']['sha256']: raise ValueError('voice_sdist_hash_mismatch: ' + sdist.name)
        source = work / 'src' / entry['name']
        with tarfile.open(sdist) as tar: tar.extractall(source, filter='data')
        [top] = source.iterdir()
        wheels = work / 'wheels' / entry['name']
        subprocess.run([str(venv), '-I', '-m', 'pip', '--isolated', 'wheel', '--no-build-isolation', '--no-deps', '--no-index',
                        '--no-cache-dir', '--disable-pip-version-check', '--wheel-dir', str(wheels), str(top)], env=env, check=True, timeout=1800)
        [wheel] = wheels.iterdir()
        built.append(dict(name=entry['name'], file=wheel.name, sha256=sha(wheel), toolchain=toolchain(venv, top, platform),
                          pinned=dict(file=entry['file'], sha256=entry['sha256'], toolchain=entry['toolchain'])))
        os.replace(wheel, output / wheel.name)
    shutil.rmtree(work)
    differ = [wheel['file'] for wheel in built if (wheel['file'], wheel['sha256']) != (wheel['pinned']['file'], wheel['pinned']['sha256'])]
    if differ: raise ValueError('voice_wheel_differs_from_pin: ' + ', '.join(differ) + '\n' + json.dumps(built))
    return built


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output', type=Path, default=ROOT / VOICE_WHEELS / HOST)
    args = parser.parse_args()
    print(json.dumps(build(args.output)))

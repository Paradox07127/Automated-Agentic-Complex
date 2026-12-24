#!/usr/bin/env python3
"""Build the voice frontend's wheels that PyPI has only as sdists, which app/packaging/voice-frontend-wheels.lock.json pins.

Run it with the bundled runtime's CPython 3.12 (agent/.venv's base on macOS, the host's python.exe on Windows). Prints one
JSON line: the wheels.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from harness_runtime import HOST, LAYOUT, ROOT, VOICE_WHEELS, fetch, voice_wheels

BUILD_LOCK = 'app/packaging/requirements-voice-wheel-build.lock'


def build(output, python=sys.executable, root=ROOT, platform=HOST):
    """The names of the wheels, which go into output once all are built."""
    output = Path(output).resolve(); output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.build-', dir=output) as temporary:
        work = Path(temporary); wheels = work / 'wheels'
        sources = [fetch(wheel['sdist']['url'], work / wheel['sdist']['url'].rsplit('/', 1)[1], wheel['sdist']['sha256'])
                   for wheel in voice_wheels(root)]
        subprocess.run([str(python), '-I', '-m', 'venv', str(work / 'venv')], check=True, timeout=120)
        venv = work / 'venv' / LAYOUT[platform]['venv_python']
        pip = [str(venv), '-I', '-m', 'pip', '--isolated']
        subprocess.run([*pip, 'install', '--require-hashes', '--only-binary=:all:', '--no-cache-dir', '--disable-pip-version-check',
                        '--index-url', 'https://pypi.org/simple', '-r', str(Path(root) / BUILD_LOCK)], check=True, timeout=600)
        # pyopenjtalk's setup.py runs the venv's cmake from PATH.
        env = dict(os.environ, PATH=str(venv.parent) + os.pathsep + os.environ['PATH'])
        for number, sdist in enumerate(sources):
            source = work / f'src{number}'
            with tarfile.open(sdist) as tar: tar.extractall(source, filter='data')
            [top] = source.iterdir()
            subprocess.run([*pip, 'wheel', '--no-build-isolation', '--no-deps', '--no-index', '--no-cache-dir',
                            '--disable-pip-version-check', '--wheel-dir', str(wheels), str(top)], env=env, check=True, timeout=1800)
        return [wheel.replace(output / wheel.name).name for wheel in sorted(wheels.iterdir())]


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output', type=Path, default=ROOT / VOICE_WHEELS / HOST)
    print(json.dumps(build(parser.parse_args().output)))

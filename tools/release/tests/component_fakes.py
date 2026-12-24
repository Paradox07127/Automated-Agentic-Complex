"""Stand-ins for what the component builds download and run: the payload's Python is this one, and pip finds the wheels given here."""
import io
import json
from pathlib import Path
import sys
import tarfile
import zipfile

import build_mocap_component as mocap

# As that Python runs a script: with the packages beside it.
RUNNER = "import runpy, sys; sys.path.insert(0, sys.argv[1]); runpy.run_path(sys.argv[2], run_name='__main__')"


def python_archive(platform, *names):
    """A python-build-standalone archive with names, empty files, besides."""
    data, site, python = io.BytesIO(), mocap.SITE_PACKAGES[platform], mocap.PYTHON_PATH[platform]
    script = f"""#!/bin/sh
shift 4
exec "{sys.executable}" -B -c "{RUNNER}" "${{0%{python}}}{site}" "$@"
"""
    with tarfile.open(fileobj=data, mode='w:gz') as tar:
        for name in (python, f'{site}/pip/__init__.py', *names):
            info = tarfile.TarInfo(name)
            info.mode = 0o755
            raw = script.encode() if name == python else b''
            info.size = len(raw)
            tar.addfile(info, io.BytesIO(raw))
        link = tarfile.TarInfo('python/bin/python3')
        link.type, link.linkname = tarfile.SYMTYPE, 'python3.12'
        tar.addfile(link)
    return data.getvalue()


def wheel(path, files):
    with zipfile.ZipFile(path, 'w') as z:
        for name, text in files.items():
            z.writestr(name, text)


def pip(packages, calls):
    """run() of the builds: packages, {step: {file name: a wheel's files, or None for a source archive}}, as pip fetches and builds them."""
    def run(step, command, env):
        calls.append([str(part) for part in command])
        action = command[4]
        if action == 'download':
            folder = Path(command[command.index('--dest') + 1])
            folder.mkdir(parents=True)
            for name, files in packages[step].items():
                wheel(folder / name, files or {})
        elif action == 'install':
            items = [{'download_info': {'url': 'https://files.example/' + name.replace('+', '%2B')}} for name in packages[step]]
            Path(command[command.index('--report') + 1]).write_text(json.dumps({'install': items}), encoding='utf-8')
        else:
            wheel(command[command.index('--wheel-dir') + 1] / f'{step}_built-1-py3-none-any.whl', {f'{step}_built.py': ''})
    return run

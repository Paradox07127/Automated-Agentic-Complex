"""Prepare the locked personal-agent dependencies outside a release app, once for each content of their locks."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
from source_fingerprint import digest
LOCKS = ('agent/agentd/requirements-character-agent.lock', 'app/packaging/requirements-content.lock',
         'agent/agentd/character_agent/pi-runtime/package-lock.json', 'app/packaging/node-runtime.lock.json',
         'agent/agentd/character_agent/harness/pi_install_runtime.py', 'app/packaging/search-tools.lock.json',
         'app/packaging/requirements-voice-frontend.lock', 'app/packaging/voice-frontend-wheels.lock.json',
         'agent/agentd/character_agent/pi-runtime/package.json', 'agent/agentd/character_agent/pi-runtime/RUNTIME.md')
# The locks agentd's development venv holds too (tools/qa/gate_daemon.py VENV_LOCKS).
PYTHON_LOCKS = LOCKS[:2]
# The voice text frontend's lock, installed without dependency resolution: g2p-en declares distance (GPL), nltk joblib and
# onnxruntime packaging, protobuf and flatbuffers, which the text sidecar never imports.
VOICE_LOCK = LOCKS[6]
# The voice packages PyPI has only as sdists; build_voice_wheels.py builds their wheels into VOICE_WHEELS/<platform>.
VOICE_WHEELS_LOCK = LOCKS[7]
# The prepared runtime's site directories and the locks each holds: agentd's packages, and those only the text sidecar needs.
SITES = {'python-site': PYTHON_LOCKS, 'voice-site': (VOICE_LOCK,)}
VOICE_WHEELS = '.local/cache/voice-frontend-wheels'
HOST = 'win32-x64' if sys.platform == 'win32' else 'darwin-arm64'
LAYOUT = {'darwin-arm64': {'node': 'node/bin/node', 'npm': 'node/lib/node_modules/npm/bin/npm-cli.js', 'venv_python': 'bin/python', 'exe': ''},
          'win32-x64': {'node': 'node/node.exe', 'npm': 'node/node_modules/npm/bin/npm-cli.js', 'venv_python': 'Scripts/python.exe', 'exe': '.exe'}}


def fetch(url, path, want):
    """path once it holds the bytes of the hex sha256 want (at 128 digits a sha512), downloaded from url unless it does."""
    def wanted(file):
        with open(file, 'rb') as stream:
            return hashlib.file_digest(stream, 'sha512' if len(want) == 128 else 'sha256').hexdigest() == want
    path = Path(path)
    if path.is_file() and wanted(path): return path
    path.parent.mkdir(parents=True, exist_ok=True)
    part = path.with_name(path.name + '.part')
    for _ in range(3):
        try:
            with urllib.request.urlopen(url, timeout=60) as response, part.open('wb') as output: shutil.copyfileobj(response, output)
            if wanted(part): return part.replace(path)
            error = ValueError('download_hash_mismatch: ' + url)
        except OSError as failure: error = failure
        part.unlink(missing_ok=True)
    raise error


def locked(lock, platform=HOST):
    """The lock's entry for platform: the top level is one platform, `platforms` overrides archive, url and sha256."""
    if platform == lock['platform']: return lock
    return lock | {'platform': platform} | lock['platforms'][platform]


def unpack(lock, scratch):
    """Fetch the archive of a lock's entry into scratch and unpack it there; return the one directory it holds."""
    archive = fetch(lock['url'], scratch / lock['archive'], lock['sha256'])
    if lock['archive'].endswith('.zip'):
        with zipfile.ZipFile(archive) as packed: packed.extractall(scratch / 'extract')
    else:
        with tarfile.open(archive, 'r:gz') as tar:
            tar.extractall(scratch / 'extract', filter='data')
    return scratch / 'extract' / lock['archive'].removesuffix('.zip').removesuffix('.tar.gz')


def lock_hashes(root=ROOT):
    return {name: digest(root / name) for name in LOCKS}


def pi_version(root=ROOT):
    return json.loads((root / LOCKS[2]).read_text(encoding='utf-8'))['packages']['node_modules/@earendil-works/pi-coding-agent']['version']


def pi_bundle(locks):
    """A number for what harness.pi holds, from a prepared runtime's `locks`: Pi's packages, Node, rg and fd, its
    package.json and RUNTIME.md, and pi_install_runtime.py, which says what of Pi pi_runner.mjs finds in it. It has no order: agentd runs with the bundle of
    its own number only."""
    return str(int(hashlib.sha256(''.join(locks[name] for name in (*LOCKS[2:6], *LOCKS[8:])).encode()).hexdigest()[:8], 16))


def voice_wheels(root=ROOT):
    return json.loads((Path(root) / VOICE_WHEELS_LOCK).read_text(encoding='utf-8'))['wheels']


def refuse_outside_links(directory):
    root = Path(directory).resolve()
    for path in root.rglob('*'):
        if (path.is_symlink() or path.is_junction()) and not path.resolve().is_relative_to(root):
            raise ValueError('runtime_external_symlink: ' + path.relative_to(root).as_posix())


def verify_node(node, version, platform=HOST):
    windows = platform.startswith('win32')
    # node.exe aborts at start without SYSTEMROOT.
    env = {'SYSTEMROOT': os.environ['SYSTEMROOT']} if windows else {'PATH': '/usr/bin:/bin', 'HOME': '/var/empty'}
    actual = subprocess.check_output([str(node), '--version'], text=True, timeout=10, env=env, encoding='utf-8', errors='replace').strip()
    if actual != 'v' + version: raise ValueError('node_version_mismatch')
    if windows: return
    dependencies = subprocess.check_output(['/usr/bin/otool', '-L', str(node)], text=True, timeout=10, encoding='utf-8', errors='replace')
    for line in dependencies.splitlines()[1:]:
        dependency = line.strip().split(' (', 1)[0]
        if not dependency.startswith(('/usr/lib/', '/System/Library/')):
            raise ValueError('node_external_library: ' + dependency)


def install_python_sites(pip_python, staging, wheels, root=ROOT):
    """pip install each of SITES into staging: wheels only, by hash, the voice site without dependencies and then with the
    built wheels of voice_wheels, whose sdists are pinned instead."""
    pip = [str(pip_python), '-I', '-m', 'pip', '--isolated', 'install', '--no-compile', '--disable-pip-version-check']
    for site, locks in SITES.items():
        subprocess.run([*pip, '--require-hashes', '--only-binary=:all:', '--index-url', 'https://pypi.org/simple',
                        *(['--no-deps'] if site == 'voice-site' else []), '--target', str(staging / site),
                        *[arg for name in locks for arg in ('-r', str(root / name))]], check=True, timeout=600)
    subprocess.run([*pip, '--no-deps', '--no-index', '--find-links', str(wheels), '--target', str(staging / 'voice-site'),
                    *[f'{wheel["name"]}=={wheel["version"]}' for wheel in voice_wheels(root)]], check=True, timeout=600)


def install_search_tools(staging, scratch, root=ROOT):
    """rg and fd, which Pi's grep and find run, in pi-runtime/bin, where pi_config.py looks for them; their licences in licenses/."""
    programs, licenses = staging / 'pi-runtime/bin', staging / 'licenses'
    programs.mkdir(); licenses.mkdir()
    for name, lock in json.loads((root / LOCKS[5]).read_text(encoding='utf-8'))['tools'].items():
        source = unpack(locked(lock), scratch)
        shutil.move(source / (lock['program'] + LAYOUT[HOST]['exe']), programs)
        for license in lock['licenses']: shutil.move(source / license, licenses / f'{name}-{license}')


def runtime_directory(cache, root=ROOT):
    """Where prepare keeps the runtime of the checkout's locks."""
    return Path(cache).resolve() / hashlib.sha256(json.dumps(lock_hashes(root), sort_keys=True).encode()).hexdigest()[:16]


def prepare(cache, python, root=ROOT, wheels=None):
    """runtime_directory, made first when it is not there. It gets its name once it is complete, so one that is there is."""
    destination = runtime_directory(cache, root)
    if destination.is_dir(): return destination
    lock = locked(json.loads((root / LOCKS[3]).read_text(encoding='utf-8')))
    layout = LAYOUT[HOST]
    if not lock['url'].startswith('https://nodejs.org/dist/'):
        raise ValueError('invalid_node_lock')
    wheels = Path(wheels or root / VOICE_WHEELS / HOST).resolve()
    for wheel in voice_wheels(root):
        if not list(wheels.glob(f'{wheel["name"]}-{wheel["version"]}-*.whl')):
            raise ValueError(f'voice_wheel_missing: {wheel["name"]} {wheel["version"]} in {wheels}; '
                             'build it with tools/release/build_voice_wheels.py')
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.harness-runtime-', dir=destination.parent) as temporary:
        temporary = Path(temporary); staging = temporary / 'payload'; staging.mkdir()
        shutil.move(unpack(lock, temporary), staging / 'node')
        verify_node(staging / layout['node'], lock['version'])
        # The development uv venv need not contain pip. Bootstrap only a
        # disposable installer venv, never mutate the developer interpreter.
        installer = temporary / 'installer'
        subprocess.run([str(python), '-I', '-m', 'venv', str(installer)], check=True, timeout=60)
        install_python_sites(installer / layout['venv_python'], staging, wheels, root)
        sys.path.insert(0, str(root / 'agent/agentd'))
        from character_agent.harness.pi_install_runtime import install_runtime
        install_runtime(staging / 'pi-runtime', staging / layout['npm'], platform=HOST,
                        source=root / 'agent/agentd/character_agent/pi-runtime', node=staging / layout['node'])
        install_search_tools(staging, temporary, root)
        refuse_outside_links(staging)
        manifest = {'schema': 'endfield-personal-agent-runtime/v1', 'locks': lock_hashes(root),
                    'node_version': lock['version'], 'pi_version': pi_version(root)}
        (staging / 'manifest.json').write_text(json.dumps(manifest, indent=2)+'\n', encoding='utf-8')
        staging.rename(destination)
    return destination


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cache', type=Path, default=ROOT / '.local/cache/personal-agent-runtime')
    parser.add_argument('--python', type=Path, default=ROOT / 'agent/.venv/bin/python')
    parser.add_argument('--wheels', type=Path, default=ROOT / VOICE_WHEELS / HOST)
    args = parser.parse_args()
    directory = prepare(args.cache, args.python.absolute(), wheels=args.wheels)
    print(json.dumps({'directory': str(directory)} | json.loads((directory / 'manifest.json').read_text(encoding='utf-8'))))

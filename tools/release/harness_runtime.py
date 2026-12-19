"""Prepare and verify locked personal-agent dependencies outside a release app.

Network installation belongs to this explicit preparation command. Staging only
accepts a complete, current, hash-verified result and never finds a global CLI.
"""
import argparse
import hashlib
from importlib import metadata
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[2]
# The locks a prepared runtime is installed from, and the recipe that bundles Pi's entries from its npm tree.
LOCKS = ('agent/agentd/requirements-character-agent.lock', 'app/packaging/requirements-content.lock',
         'agent/agentd/character_agent/pi-runtime/package-lock.json', 'app/packaging/node-runtime.lock.json',
         'agent/agentd/character_agent/harness/pi_install_runtime.py', 'app/packaging/requirements-voice-frontend.lock')
# The locks agentd's development venv holds too (tools/qa/gate_daemon.py VENV_LOCKS).
PYTHON_LOCKS = LOCKS[:2]
# The voice text frontend's lock: only in the release's python-site, installed after PYTHON_LOCKS without dependency
# resolution, since g2p-en declares distance (GPL) and never imports it.
VOICE_LOCK = LOCKS[5]
# The wheels the voice lock pins that PyPI has only as sdists: build_voice_wheels.py builds them into VOICE_WHEELS/<platform>,
# platform a key of VOICE_WHEELS_LOCK's platforms; jieba's wheel has one name and other bytes on each platform.
VOICE_WHEELS_LOCK = 'app/packaging/voice-frontend-wheels.lock.json'
VOICE_WHEELS = '.local/cache/voice-frontend-wheels'
HOST = 'win32-x64' if sys.platform == 'win32' else 'darwin-arm64'
# Paths in the prepared runtime (node/ is the official archive's root) and in a venv.
LAYOUT = {'darwin-arm64': {'node': 'node/bin/node', 'npm': 'node/lib/node_modules/npm/bin/npm-cli.js', 'venv_python': 'bin/python'},
          'win32-x64': {'node': 'node/node.exe', 'npm': 'node/node_modules/npm/bin/npm-cli.js', 'venv_python': 'Scripts/python.exe'}}


def sha(path): return hashlib.sha256(Path(path).read_bytes()).hexdigest()
def normalized(name): return re.sub(r'[-_.]+', '-', name).lower()


def locked(lock, platform=HOST):
    """The lock's entry for platform: the top level is one platform, `platforms` overrides archive, url and sha256."""
    if platform == lock['platform']: return lock
    return lock | {'platform': platform} | lock['platforms'][platform]


def lock_hashes(root=ROOT):
    return {name: sha(root / name) for name in LOCKS}


def pi_version(root=ROOT):
    """The Pi SDK version pi-runtime's package-lock.json pins."""
    return json.loads((root / LOCKS[2]).read_text(encoding='utf-8'))['packages']['node_modules/@earendil-works/pi-coding-agent']['version']


def voice_wheels(root=ROOT, platform=HOST):
    """The built wheels platform installs: name, version, sdist and the platform's file, sha256 and toolchain. Each
    platform builds its own, pure-Python ones too: a wheel holds its files' modes, and Windows has none."""
    lock = json.loads((Path(root) / VOICE_WHEELS_LOCK).read_text(encoding='utf-8'))
    if lock.get('schema') != 'endfield-built-wheels/v1': raise ValueError('invalid_voice_wheels_lock')
    return [{key: entry[key] for key in ('name', 'version', 'sdist')} | entry['platforms'][platform] for entry in lock['wheels']]


def python_pins(root=ROOT):
    pins = {}
    for name in (*PYTHON_LOCKS, VOICE_LOCK):
        for line in (root / name).read_text(encoding='utf-8').splitlines():
            if not line.strip() or line.lstrip().startswith('#'): continue
            match = re.fullmatch(r'([A-Za-z0-9_.-]+)==([^ ]+)( ; sys_platform == "win32")? (--hash=sha256:[0-9a-f]{64})(?: --hash=sha256:[0-9a-f]{64})*', line.strip())
            if not match: raise ValueError('unhashed_python_dependency')
            if match.group(3) and sys.platform != 'win32': continue
            key = normalized(match.group(1)); value = match.group(2)
            if key in pins and pins[key] != value: raise ValueError('conflicting_python_dependency')
            pins[key] = value
    return pins


def verify_python_site(site, pins):
    actual = {}
    for distribution in metadata.distributions(path=[str(site)]):
        name = normalized(distribution.metadata['Name'])
        if name in actual: raise ValueError('duplicate_python_distribution: ' + name)
        actual[name] = distribution.version
    for name, version in pins.items():
        if actual.get(name) != version: raise ValueError('python_dependency_mismatch: ' + name)
    extra = actual.keys() - pins.keys()
    if extra: raise ValueError('unlocked_python_distributions: ' + ', '.join(sorted(extra)))
    return actual


def inventory_tree(directory):
    root = Path(directory).resolve(); files = {}
    for path in sorted(root.rglob('*')):
        relative = path.relative_to(root).as_posix()
        if relative == 'manifest.json' or '__pycache__' in path.parts or path.suffix == '.pyc': continue
        if path.is_symlink():
            if not path.resolve().is_relative_to(root): raise ValueError('runtime_external_symlink: ' + relative)
            files[relative] = {'symlink': os.readlink(path)}
        elif path.is_file():
            files[relative] = {'sha256': sha(path), 'executable': bool(path.stat().st_mode & 0o111)}
    return files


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


def validate_runtime(directory, root=ROOT, *, execute=False, platform=HOST):
    directory = Path(directory).resolve()
    manifest = json.loads((directory / 'manifest.json').read_text(encoding='utf-8'))
    if manifest.get('schema') != 'endfield-personal-agent-runtime/v1' or manifest.get('locks') != lock_hashes(root):
        raise ValueError('harness_runtime_locks_stale')
    if inventory_tree(directory) != manifest.get('files'): raise ValueError('harness_runtime_integrity_mismatch')
    verify_python_site(directory / 'python-site', python_pins(root))
    lock = json.loads((root / LOCKS[3]).read_text(encoding='utf-8'))
    if manifest.get('node_version') != lock['version']: raise ValueError('node_version_mismatch')
    package = json.loads((directory / 'pi-runtime/node_modules/@earendil-works/pi-coding-agent/package.json').read_text(encoding='utf-8'))
    if package.get('version') != pi_version(root): raise ValueError('pi_sdk_version_mismatch')
    for relative in (LAYOUT[platform]['node'], 'node/LICENSE', 'pi-runtime/runtime-manifest.json', 'pi-runtime/THIRD-PARTY-LICENSES.txt'):
        if not (directory / relative).is_file(): raise ValueError('harness_runtime_incomplete')
    if execute: verify_node(directory / LAYOUT[platform]['node'], lock['version'], platform)
    return manifest


def copy_python_site(overlay, destination):
    """Copy the site prepared from the hash-locked wheels to the fresh runtime prefix."""
    # pip --target puts console-script launchers in <overlay>/bin; they name the build host's python by absolute path
    # and nothing in the runtime runs them.
    shutil.copytree(overlay, destination, symlinks=True,
                    ignore=lambda directory, names: [name for name in names if name == '__pycache__' or name.endswith('.pyc')
                                                     or Path(directory) == overlay and name == 'bin'])


def check_voice_wheels(wheels, root=ROOT, platform=HOST):
    """Raise unless wheels holds every built wheel of voice_wheels with its pinned sha256."""
    for wheel in voice_wheels(root, platform):
        path = Path(wheels) / wheel['file']
        if not wheel['file'] or not path.is_file() or sha(path) != wheel['sha256']:
            raise ValueError(f'voice_wheel_missing: {wheel["name"]} {wheel["file"]} in {wheels}; '
                             'build it with tools/release/build_voice_wheels.py')


def install_python_site(pip_python, site, wheels, root=ROOT):
    """pip install PYTHON_LOCKS into site, then VOICE_LOCK without dependencies with wheels as a source; hashes required,
    wheels only: the built ones are wheels too, so nothing is built here."""
    command = [str(pip_python), '-I', '-m', 'pip', '--isolated', 'install', '--require-hashes', '--only-binary=:all:',
               '--no-compile', '--disable-pip-version-check', '--index-url', 'https://pypi.org/simple']
    subprocess.run([*command, '--target', str(site), *[arg for name in PYTHON_LOCKS for arg in ('-r', str(root / name))]],
                   check=True, timeout=300)
    # The second install into the same target leaves the first one's bin/ in place and warns; nothing ships bin/.
    subprocess.run([*command, '--no-deps', '--find-links', str(wheels), '--target', str(site), '-r', str(root / VOICE_LOCK)],
                   check=True, timeout=600)


def prepare(destination, python, root=ROOT, wheels=None):
    """wheels: the directory of the built voice wheels, default <root>/VOICE_WHEELS/HOST."""
    destination = Path(destination).resolve(); python = Path(python).absolute()
    if destination.exists():
        return validate_runtime(destination, root, execute=True)
    lock = locked(json.loads((root / LOCKS[3]).read_text(encoding='utf-8')))
    layout = LAYOUT[HOST]
    if lock['schema'] != 'endfield-node-runtime/v1' or not lock['url'].startswith('https://nodejs.org/dist/'):
        raise ValueError('invalid_node_lock')
    wheels = Path(wheels or root / VOICE_WHEELS / HOST).resolve()
    check_voice_wheels(wheels, root)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.harness-runtime-', dir=destination.parent) as temporary:
        temporary = Path(temporary); staging = temporary / 'payload'; staging.mkdir()
        archive = temporary / lock['archive']
        with urllib.request.urlopen(lock['url'], timeout=60) as response, archive.open('wb') as output:
            shutil.copyfileobj(response, output)
        if sha(archive) != lock['sha256']: raise ValueError('node_archive_hash_mismatch')
        if lock['archive'].endswith('.zip'):
            with zipfile.ZipFile(archive) as packed: packed.extractall(temporary / 'extract')
        else:
            with tarfile.open(archive, 'r:gz') as tar:
                tar.extractall(temporary / 'extract', filter='data')
        source = temporary / 'extract' / lock['archive'].removesuffix('.zip').removesuffix('.tar.gz')
        shutil.move(source, staging / 'node')
        verify_node(staging / layout['node'], lock['version'])
        site = staging / 'python-site'
        # The development uv venv need not contain pip. Bootstrap only a
        # disposable installer venv, never mutate the developer interpreter.
        installer = temporary / 'installer'
        subprocess.run([str(python), '-I', '-m', 'venv', str(installer)], check=True, timeout=60)
        install_python_site(installer / layout['venv_python'], site, wheels, root)
        verify_python_site(site, python_pins(root))
        sys.path.insert(0, str(root / 'agent/agentd'))
        from character_agent.harness.pi_install_runtime import install_runtime
        install_runtime(staging / 'pi-runtime', staging / layout['npm'], platform=HOST,
                        source=root / 'agent/agentd/character_agent/pi-runtime', node=staging / layout['node'])
        manifest = {'schema': 'endfield-personal-agent-runtime/v1', 'locks': lock_hashes(root),
                    'node_version': lock['version'], 'pi_version': pi_version(root),
                    'files': inventory_tree(staging)}
        (staging / 'manifest.json').write_text(json.dumps(manifest, indent=2)+'\n', encoding='utf-8')
        validate_runtime(staging, root, execute=True)
        shutil.move(staging, destination)
    return manifest


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--python', type=Path, default=ROOT / 'agent/.venv/bin/python')
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    result = validate_runtime(args.output, execute=True) if args.check else prepare(args.output, args.python)
    print(json.dumps({key: value for key, value in result.items() if key != 'files'}))

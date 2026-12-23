#!/usr/bin/env python3
"""Check that NOTICE names every third-party component a built app carries or downloads. Exits 1 if one is missing.

usage: check_notice.py [--notice PATH]
Names come from the locks and lists the packaging reads: the runtime.python and service.mocap Python locks, the runtime
npm trees of the web interface, the desktop shell and Pi, the Electron and Node.js runtime locks, the native libraries
whose licences build_components copies, the voice engines' locks and LICENSES/, the GSV text frontend's licences and nltk
data, the motion capture component's notice, the voice model manifests and, where the checkout has them, the renderer's
third_party/ directories.
It checks only that each name is listed, not versions or licence texts.
"""
import argparse
import ast
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'tools/release'), str(ROOT / 'agent/agentd/character_agent/harness')]
from harness_runtime import LOCKS  # noqa: E402
from pi_install_runtime import PRUNED_SCOPES  # noqa: E402

MOCAP_LOCKS = 'mocap/requirements-instant-*.lock'
NPM_PROJECTS = ('web', 'app/electron')
PI_LOCK = 'agent/agentd/character_agent/pi-runtime/package-lock.json'
# The runtimes these locks pin, by the names NOTICE gives them.
RUNTIME_LOCKS = {'app/packaging/electron-runtime.lock.json': 'Electron', 'app/packaging/node-runtime.lock.json': 'Node.js'}
BUILD_COMPONENTS = 'tools/release/build_components.py'
VOICE = ('voice/gsv', 'voice/breeze')
GSV_FRONTEND = 'voice/gsv/stage_frontend.py'
GSV_FRONTEND_LOCK = 'voice/gsv/frontend.lock.json'
MOCAP_COMPONENT = 'tools/release/build_mocap_component.py'
MOCAP_SETUP = 'mocap/setup_windows.py'
GSV_MODELS = 'agent/agentd/voice/gsv_base_manifest.json'
BREEZE_MODELS = 'agent/agentd/voice/breeze_models.json'
RENDERER = 'private/renderer'
LICENCES = r'MIT|Apache-2\.0|BSD-\d-Clause'
LICENSE_SUFFIX = re.compile(rf'-({LICENCES})$')
REPOSITORY = re.compile(r'https://(?:huggingface\.co|github\.com)/([\w.-]+/[\w.-]+)/')


def normalized(name):
    return re.sub(r'[-_.]+', '-', name).lower()


def lock_names(path):
    return re.findall(r'^([A-Za-z0-9][A-Za-z0-9._-]*)==', path.read_text(encoding='utf-8'), re.M)


def npm_tree(project):
    """The packages package-lock.json resolves for package.json's dependencies, as npm finds them up the tree."""
    packages = json.loads((project / 'package-lock.json').read_text(encoding='utf-8'))['packages']
    found, todo = set(), [('', name) for name in json.loads((project / 'package.json').read_text(encoding='utf-8')).get('dependencies', {})]
    while todo:
        parent, name = todo.pop()
        key = (parent + '/' if parent else '') + 'node_modules/' + name
        while key not in packages and parent:
            parent = parent.rsplit('/node_modules/', 1)[0] if '/node_modules/' in parent else ''
            key = (parent + '/' if parent else '') + 'node_modules/' + name
        if key not in packages or key in found: continue
        found.add(key)
        entry = packages[key]
        todo += [(key, dep) for dep in {**entry.get('dependencies', {}), **entry.get('optionalDependencies', {})}]
    return {key.rsplit('node_modules/', 1)[1] for key in found}


def constants(path, *names):
    """The literal values of path's top-level assignments to names, read without importing it."""
    tree = ast.parse(path.read_text(encoding='utf-8'))
    return {node.targets[0].id: ast.literal_eval(node.value) for node in tree.body
            if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name) and node.targets[0].id in names}


def packages(root):
    """{source: names} of packages and runtimes, which NOTICE lists as items of comma-separated lists; the names of the
    .lock sources are Python's, which compare normalized."""
    found = {lock: lock_names(root / lock) for lock in LOCKS if lock.endswith('.lock')}
    found |= {lock: [name] for lock, name in RUNTIME_LOCKS.items()}
    found |= {path.relative_to(root).as_posix(): lock_names(path) for path in sorted(root.glob(MOCAP_LOCKS))}
    found |= {project + '/package-lock.json': sorted(npm_tree(root / project)) for project in NPM_PROJECTS}
    pi = json.loads((root / PI_LOCK).read_text(encoding='utf-8'))['packages']
    found[PI_LOCK] = sorted({key.rsplit('node_modules/', 1)[1] for key, entry in pi.items() if key and not entry.get('dev')
                             and not key.rsplit('node_modules/', 1)[1].startswith(tuple(s + '/' for s in PRUNED_SCOPES))})
    return found


def components(root):
    """{source: names} of components, which NOTICE may name anywhere in a line."""
    found = {}
    # build_components copies the licence of each X_LICENSE and IMAGE_LICENSES entry.
    found[BUILD_COMPONENTS] = []
    for node in ast.parse((root / BUILD_COMPONENTS).read_text(encoding='utf-8')).body:
        target = node.targets[0].id if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name) else ''
        if target.endswith('_LICENSE'):
            found[BUILD_COMPONENTS].append(target.removesuffix('_LICENSE').lower())
        elif target == 'IMAGE_LICENSES':
            found[BUILD_COMPONENTS] += [ast.literal_eval(key) for key in node.value.keys]
    for engine in VOICE:
        lock = json.loads((root / engine / 'lock.json').read_text(encoding='utf-8'))
        found[engine + '/lock.json'] = [key for key, value in lock.items() if isinstance(value, dict) and 'url' in value]
        found[engine + '/LICENSES'] = [LICENSE_SUFFIX.sub('', path.stem) for path in sorted((root / engine / 'LICENSES').rglob('*'))
                                       if path.is_file()]
    frontend = constants(root / GSV_FRONTEND, 'LICENSES')['LICENSES'].values()
    found[GSV_FRONTEND] = [re.sub(r'-LICENSE(\.txt)?$', '', name) for name in frontend if re.search(r'-LICENSE(\.txt)?$', name)]
    nltk = json.loads((root / GSV_FRONTEND_LOCK).read_text(encoding='utf-8'))['nltk_data']
    found[GSV_FRONTEND_LOCK] = [Path(entry['path']).stem for entry in nltk]
    notice = constants(root / MOCAP_COMPONENT, 'NOTICE')['NOTICE']
    found[MOCAP_COMPONENT] = [Path(line.split()[0]).name for line in notice.splitlines()[1:] if line.strip()]
    setup = constants(root / MOCAP_SETUP, 'INSTANTHMR_CODE', 'INSTANTHMR_MODEL', 'OTHER_MODELS')
    found[MOCAP_SETUP] = [REPOSITORY.match(setup['INSTANTHMR_CODE'])[1], setup['INSTANTHMR_MODEL'][0], *setup['OTHER_MODELS']]
    gsv = json.loads((root / GSV_MODELS).read_text(encoding='utf-8'))['files']
    found[GSV_MODELS] = sorted({REPOSITORY.match(entry['url'])[1] for entry in gsv})
    found[BREEZE_MODELS] = [json.loads((root / BREEZE_MODELS).read_text(encoding='utf-8'))['repo']]
    renderer = root / RENDERER
    if renderer.is_dir():  # a public checkout has no renderer sources
        found[RENDERER] = sorted(path.name for path in renderer.glob('*/third_party/*') if path.is_dir())
    return found


def listed(text):
    """The names NOTICE gives as list items: a word alone between commas or full stops, or before a '('."""
    names = set()
    for segment in re.split(r',\s*|\.\s+|\.$|;\s*|\n', text, flags=re.M):
        match = re.match(r'\s*(\S+?)(?:\s*$|\s+\()', segment)
        if match: names.add(match[1])
    return names


def missing(text, root=ROOT):
    """[(source, name)] of the names text does not list."""
    items, lower = listed(text), text.lower()
    python = {normalized(item) for item in items}
    gaps = [(source, name) for source, names in packages(root).items() for name in names
            if (normalized(name) not in python if source.endswith('.lock') else name not in items)]
    # A component's name counts as a whole name or as the start of its licence text's name (ggml-MIT.txt), not as a part
    # of a longer name such as ggml-llama.cpp.
    gaps += [(source, name) for source, names in components(root).items() for name in names
             if not re.search(rf'(?<![-\w.]){re.escape(name.lower())}(?!\w|-(?!(?i:{LICENCES})\b))', lower)]
    return gaps


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--notice', type=Path, default=ROOT / 'NOTICE')
    a = ap.parse_args(argv)
    gaps = missing(a.notice.read_text(encoding='utf-8'))
    for source, name in gaps:
        print(f'  {name}  ({source})')
    print(f'CHECK-NOTICE {"FAIL: " + str(len(gaps)) + " not in " + str(a.notice) if gaps else "PASS"}')
    return 1 if gaps else 0


if __name__ == '__main__':
    sys.exit(main())

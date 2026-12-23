"""Keep imports pointing the allowed way in the Electron shell and in agentd; known exceptions only shrink."""
import ast
import posixpath
import re
import subprocess
import sys
from pathlib import Path

SHELL = 'app/electron/src/'
AGENTD = 'agent/agentd/'
TS_IMPORT = re.compile(r'''(?:\bfrom|\bimport\s*\(?|\brequire\s*\()\s*(['"`])([^'"`\n]+)\1''')
PLATFORM_DIR = SHELL + 'main/platform/'
PLATFORM_NAME = re.compile(r'''['"`](darwin|win32|linux)['"`]''')
PLATFORM_READ = re.compile(r'\bprocess\.platform\b')
PLATFORM_RULE = ('only src/main/platform/ names a platform, and only its index.ts reads process.platform',
                 'Use a function of src/main/platform/index.ts')
SHARED = 'src/common is shared by main and preload and imports neither'
SHELL_RULES = {
    ('common', 'main'): (SHARED, 'Move the shared type into src/common, or move this code into src/main'),
    ('common', 'preload'): (SHARED, 'Move the shared piece into src/common, or move this code into src/preload'),
    ('common', 'electron'): ('src/common runs without Electron', 'Move this code into src/main or src/preload'),
    ('common', 'node'): ('src/common runs without Node', 'Move this code into src/main'),
    ('preload', 'main'): ('src/preload runs in the renderer and does not import src/main',
                          'Move the shared piece into src/common and import it from both'),
}
CORE = {'brain', 'observation', 'character', 'voice', 'infra'}
EDGE = {'live', 'sessions', 'character_agent', 'tool_gateway'}
INFRA_RULE = ('infra imports no other agentd package, only the standard library and third-party packages',
              'Pass the value in from the caller, or move the helper into infra')
CORE_RULE = ('core packages (brain, observation, character, voice, infra) do not import live, sessions, '
             'character_agent or tool_gateway', 'Have the caller pass a callback in, or move the rule into the core package')
RELATIVE_RULE = 'agentd imports absolutely outside character_agent/harness/'
# Known exceptions and what each is for; the list only shrinks.
ALLOWED = {
    'agent/agentd/brain/product_guide.py -> character_agent': 'its tools ask for approval and check arguments as the others do',
    'agent/agentd/brain/product_guide.py -> tool_gateway': 'it registers its tools',
    'agent/agentd/character/guide.py -> tool_gateway': 'it reads windows through computer use',
    'agent/agentd/character/proactive.py -> sessions': 'own_app_wait says what a session waits for',
    'agent/agentd/character/repeat_finder.py -> character_agent': 'room is the text limit of a language',
    'agent/agentd/character/signals.py -> sessions': 'it reads the app, test result and wait of a session event',
    'agent/agentd/character/thoughts.py -> character_agent': 'room is the text limit of a language',
    'agent/agentd/character/thoughts.py -> sessions': 'project_root names the project of a folder',
    'agent/agentd/observation/desktop_presence.py -> character_agent': 'project is the running background task',
    'agent/agentd/observation/desktop_presence.py -> sessions': 'it shows the state of the coding sessions',
}


def ls_files(root, *paths):
    out = subprocess.run(['git', 'ls-files', '-z', '-c', '-o', '--exclude-standard', '--', *paths], cwd=root,
                         capture_output=True, check=True).stdout
    return sorted({p.decode('utf-8', 'surrogateescape') for p in out.split(b'\0') if p})


def shell_violations(root, path):
    """(violations, imports seen) of one shell source."""
    text = re.sub(r'^[^\S\n]*//.*$', '', (root / path).read_text(encoding='utf-8', errors='replace'), flags=re.M)
    layer, imports, found = path[len(SHELL):].split('/', 1)[0], 0, []
    line = lambda match: text.count('\n', 0, match.start()) + 1  # noqa: E731
    for match in TS_IMPORT.finditer(text):
        imports += 1
        spec = match[2]
        target = posixpath.normpath(posixpath.join(posixpath.dirname(path), spec)) if spec.startswith('.') else ''
        into = target[len(SHELL):].split('/', 1)[0] if target.startswith(SHELL) else re.split('[:/]', spec)[0]
        if (layer, into) in SHELL_RULES:
            found.append((path, line(match), f'imports {spec}', *SHELL_RULES[layer, into], f'{path} -> {into}'))
    if not path.startswith(PLATFORM_DIR):
        found += [(path, line(m), f"names '{m[1]}'", *PLATFORM_RULE, f'{path} -> {m[1]}') for m in PLATFORM_NAME.finditer(text)]
    if path != PLATFORM_DIR + 'index.ts':
        found += [(path, line(m), f'reads {m[0]}', *PLATFORM_RULE, f'{path} -> {m[0]}') for m in PLATFORM_READ.finditer(text)]
    return found, imports


def agentd_packages(files):
    # Root modules (fsutil, c1, ...) are not packages and stay importable from everywhere.
    return {path[len(AGENTD):].split('/', 1)[0] for path in files if '/' in path[len(AGENTD):]} - {'tests'}


def agentd_imports(root, path):
    tree = ast.parse((root / path).read_bytes(), filename=path)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            yield from ((node.lineno, alias.name, 0) for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            yield node.lineno, node.module or '', node.level


def violations(root):
    """([(path, line, what it does, rule, fix, key in ALLOWED)], files scanned, imports seen)."""
    root = Path(root)
    found, files, imports = [], 0, 0
    for path in ls_files(root, SHELL):
        if not path.endswith(('.ts', '.tsx', '.mts', '.js', '.mjs', '.cjs')) or not (root / path).is_file():
            continue
        files += 1
        broken, seen = shell_violations(root, path)
        found, imports = found + broken, imports + seen
    sources = [p for p in ls_files(root, AGENTD) if p.endswith('.py') and (root / p).is_file()]
    tops = agentd_packages(sources)
    for path in sources:
        files += 1
        rel = path[len(AGENTD):]
        package = rel.split('/', 1)[0] if '/' in rel else ''
        package_path = rel.rsplit('/', 1)[0].replace('/', '.') if '/' in rel else ''
        for line, target, level in agentd_imports(root, path):
            imports += 1
            if level:
                if not rel.startswith('character_agent/harness/'):
                    module = f"{'.' * level}{target}"
                    found.append((path, line, f'imports {module}', RELATIVE_RULE,
                                  f'Write it from the agentd root, as in from {package_path or "<package>"}... import X',
                                  f'{path} -> {module}'))
                continue
            top = target.split('.', 1)[0]
            if top not in tops or top == package:
                continue
            if package == 'infra':
                found.append((path, line, f'imports {target}', *INFRA_RULE, f'{path} -> {top}'))
            elif package in CORE and top in EDGE:
                found.append((path, line, f'imports {target}', *CORE_RULE, f'{path} -> {top}'))
    return found, files, imports


def main(argv):
    root = Path(argv[1]) if len(argv) > 1 else Path(__file__).resolve().parents[2]
    found, files, imports = violations(root)
    bad = [v for v in found if v[5] not in ALLOWED]
    for path, line, what, rule, fix, _ in bad:
        print(f'LAYER {path}:{line} {what}: {rule}. {fix}.')
    seen = {v[5] for v in found}
    stale = [key for key in ALLOWED if key not in seen]
    for key in stale:
        print(f'LAYER tools/qa/layer_guard.py ALLOWED lists "{key}", which the code no longer does: delete that entry.')
    failed = len(bad) + len(stale)
    print(f'LAYER-GUARD {"FAIL" if failed else "PASS"}: {failed} violations; {files} files, {imports} imports, '
          f'{len(ALLOWED)} allowed exceptions')
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))

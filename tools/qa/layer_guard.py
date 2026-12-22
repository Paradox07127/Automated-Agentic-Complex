"""Keep imports pointing the allowed way in the Electron shell and in agentd; known exceptions only shrink."""
import ast
import json
import posixpath
import re
import subprocess
import sys
from pathlib import Path

SHELL = 'app/electron/src/'
AGENTD = 'agent/agentd/'
ALLOW = 'tools/qa/layer_guard_allow.json'
# `from '…'` (import, import type, export), `import '…'`, `import('…')` and `require('…')`.
TS_IMPORT = re.compile(r'''(?:\bfrom|\bimport\s*\(?|\brequire\s*\()\s*['"]([^'"]+)['"]''')
TS_COMMENT = re.compile(r'^\s*(?://|/?\*).*$', re.M)
SHARED = 'src/common is shared by main and preload and imports neither'
SHELL_RULES = {
    ('common', 'main'): (SHARED, 'Move the shared type into src/common, or move this code into src/main'),
    ('common', 'preload'): (SHARED, 'Move the shared piece into src/common, or move this code into src/preload'),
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


def ls_files(root, *paths):
    out = subprocess.run(['git', 'ls-files', '-z', '-c', '-o', '--exclude-standard', '--', *paths], cwd=root,
                         capture_output=True, check=True).stdout
    return sorted({p.decode('utf-8', 'surrogateescape') for p in out.split(b'\0') if p})


def shell_imports(root, path):
    """(line, specifier, importing layer, imported layer or None) for each import in a shell source."""
    text = TS_COMMENT.sub('', (root / path).read_text(encoding='utf-8', errors='replace'))
    layer = path[len(SHELL):].split('/', 1)[0]
    for match in TS_IMPORT.finditer(text):
        spec = match.group(1)
        target = posixpath.normpath(posixpath.join(posixpath.dirname(path), spec)) if spec.startswith('.') else ''
        into = target[len(SHELL):].split('/', 1)[0] if target.startswith(SHELL) else None
        yield text.count('\n', 0, match.start()) + 1, spec, layer, into


def agentd_packages(files):
    # Root modules (fsutil, c1, ...) are not packages and stay importable from everywhere.
    return {path[len(AGENTD):].split('/', 1)[0] for path in files if '/' in path[len(AGENTD):]} - {'tests'}


def agentd_imports(root, path):
    """(line, dotted target, level) for each import in an agentd module, function bodies included."""
    tree = ast.parse((root / path).read_bytes(), filename=path)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            yield from ((node.lineno, alias.name, 0) for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            yield node.lineno, node.module or '', node.level


def violations(root):
    """([(path, line, target, rule, fix, allow key)], files scanned, imports seen)."""
    root = Path(root)
    found, files, imports = [], 0, 0
    for path in ls_files(root, SHELL):
        if not path.endswith(('.ts', '.tsx', '.mts', '.js', '.mjs', '.cjs')) or not (root / path).is_file():
            continue
        files += 1
        for line, spec, layer, into in shell_imports(root, path):
            imports += 1
            if (layer, into) in SHELL_RULES:
                found.append((path, line, spec, *SHELL_RULES[layer, into], f'{path} -> src/{into}'))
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
                    found.append((path, line, module, RELATIVE_RULE,
                                  f'Write it from the agentd root, as in from {package_path or "<package>"}... import X',
                                  f'{path} -> {module}'))
                continue
            top = target.split('.', 1)[0]
            if top not in tops or top == package:
                continue
            if package == 'infra':
                found.append((path, line, target, *INFRA_RULE, f'{path} -> {top}'))
            elif package in CORE and top in EDGE:
                found.append((path, line, target, *CORE_RULE, f'{path} -> {top}'))
    return found, files, imports


def load_allow(root):
    allow = root / ALLOW
    return json.loads(allow.read_text(encoding='utf-8'))['allow'] if allow.is_file() else []


def main(argv):
    root = Path(argv[1]) if len(argv) > 1 else Path(__file__).resolve().parents[2]
    found, files, imports = violations(root)
    allow = load_allow(root)
    bad = [v for v in found if v[5] not in allow]
    for path, line, target, rule, fix, _ in bad:
        print(f'LAYER {path}:{line} imports {target}: {rule}. {fix}.')
    seen = {v[5] for v in found}
    stale = [key for key in allow if key not in seen]
    for key in stale:
        print(f'LAYER {ALLOW} lists "{key}", which the code no longer does: delete that entry.')
    failed = len(bad) + len(stale)
    print(f'LAYER-GUARD {"FAIL" if failed else "PASS"}: {failed} violations; {files} files, {imports} imports, '
          f'{len(allow)} allowed exceptions')
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))

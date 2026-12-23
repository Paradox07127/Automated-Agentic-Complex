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
# `from '…'` (import, import type, export), `import '…'`, `import('…')` and `require('…')`, read from code_only's text,
# whose strings are blank between their quotes.
TS_IMPORT = re.compile(r'''(?:\bfrom|\bimport\s*\(?|\brequire\s*\()\s*(?=['"`])''')
TS_SPECIAL = re.compile(r'''[/'"`{}]''')
TS_STRING = re.compile(r'''(['"])((?:\\.|(?!\1)[^\\\n])*)\1?''', re.S)
TS_TEMPLATE = re.compile(r'\\.|`|\$\{', re.S)
TS_REGEX = re.compile(r'/(?:[^/\\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])*/?')
# After these a `/` starts a regular expression, after anything else it divides.
TS_REGEX_AFTER = set('(,=:[!&|?{};+-*%<>~^') | {''}
TS_REGEX_WORDS = {'return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof',
                  'yield', 'await'}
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


def code_only(text):
    """(text with its comments, regular expressions and the insides of its strings blanked, line breaks kept,
    {offset of each string's opening quote: its text}); a template string with ${…} has no entry."""
    def blank(s):
        return re.sub(r'[^\n]', ' ', s)
    out, strings, holes = [], {}, []
    pos, braces, last = 0, 0, ''

    def template(at, opening):
        """Scans from at, inside a template string, to its closing backtick or its next ${."""
        nonlocal pos
        for m in TS_TEMPLATE.finditer(text, at):
            if m[0] == '`':
                if opening is not None:
                    strings[opening] = text[at:m.start()]
                out.append(blank(text[at:m.start()]) + '`')
                pos = m.end()
                return
            if m[0] == '${':
                holes.append(braces)
                out.append(blank(text[at:m.start()]) + '${')
                pos = m.end()
                return
        out.append(blank(text[at:]))
        pos = len(text)

    while m := TS_SPECIAL.search(text, pos):
        chunk, c, at = text[pos:m.start()], m[0], m.start()
        out.append(chunk)
        if chunk.strip():
            last = chunk.rstrip()
        if c in '\'"':
            s = TS_STRING.match(text, at)
            strings[at] = s[2]
            out.append(c + blank(s[2]) + s[0][len(s[2]) + 1:])
            pos, last = s.end(), c
        elif c == '`':
            out.append(c)
            template(at + 1, at)
            last = c
        elif c == '}' and holes and holes[-1] == braces:
            holes.pop()
            out.append(c)
            template(at + 1, None)
            last = '`'
        elif c in '{}':
            braces += 1 if c == '{' else -1
            out.append(c)
            pos, last = at + 1, c
        elif text.startswith('//', at) or text.startswith('/*', at):
            end = text.find('\n', at) if text[at + 1] == '/' else text.find('*/', at + 2) + 2
            end = len(text) if end < at + 2 else end
            out.append(blank(text[at:end]))
            pos = end
        else:
            word = re.search(r'[\w$]+$', last)
            if word[0] in TS_REGEX_WORDS if word else last[-1:] in TS_REGEX_AFTER:
                r = TS_REGEX.match(text, at)
                out.append(blank(r[0]))
                pos, last = r.end(), '/'
            else:
                out.append(c)
                pos, last = at + 1, c
    out.append(text[pos:])
    return ''.join(out), strings


def shell_imports(root, path):
    """(line, specifier, importing layer, imported layer or None) for each import in a shell source."""
    text, strings = code_only((root / path).read_text(encoding='utf-8', errors='replace'))
    layer = path[len(SHELL):].split('/', 1)[0]
    for match in TS_IMPORT.finditer(text):
        spec = strings.get(match.end())
        if not spec:
            continue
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

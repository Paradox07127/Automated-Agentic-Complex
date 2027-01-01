"""Catch uncheckable Windows paths, operating-system tests outside agentd's platform package, ANSI text I/O on Windows and
new browser profiles that lock the Windows account."""
import ast
import re
import sys
from pathlib import Path, PurePosixPath

sys.path.insert(0, str(Path(__file__).resolve().parent))
from layer_guard import AGENTD, ls_files  # noqa: E402

MAX_PATH = 200
RESERVED = {'CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$'} | {port + i for port in ('COM', 'LPT') for i in '123456789\u00b9\u00b2\u00b3'}
ILLEGAL = re.compile(r'[<>:"|?*\\\x00-\x1f]')
AGENTD_PLATFORM = AGENTD + 'infra/platform/'
OS_TEST = re.compile(r'\bsys\.platform\b|\bos\.name\b|\bplatform\.system\(\)')
# Operating-system tests per file; this script runs without agentd's imports.
AGENTD_PLATFORM_LIMITS = {
    'agent/agentd/codex_hook_forward.py': 1,
}
PYTHON_DIRS = ('agent/', 'protocol/', 'tools/release/', 'tools/platform/', 'tools/dev/', 'tools/qa/', 'app/helpers/', 'private/remote/')
# Their tests are checked too.
TESTS_TOO = ('tools/release/', 'tools/dev/', 'private/remote/')
SUBPROCESS_TEXT = {'run', 'Popen', 'check_output', 'check_call', 'call'}
NOT_TEXT_OPEN = {'Image', 'self', 'os', 'bz2', 'gzip', 'lzma', 'shelve', 'tarfile', 'urllib', 'wave', 'webbrowser', 'zipfile', 'sqlite3'}
MODE = re.compile(r"[rwxa+t]{1,3}")
BROWSER_PROFILE = re.compile(r'--user-data[-]dir|\blaunchPersistentContex[t]\b')
PASSWORD_TESTED = re.compile(r'\bos_password_last_changed\b|\bnew_profile\(')


def agentd_platform_violations(root):
    found = []
    for path in ls_files(root, AGENTD):
        name = path.rsplit('/', 1)[-1]
        if (not path.endswith('.py') or path.startswith(AGENTD_PLATFORM) or '/tests/' in path
                or name.startswith('test_') or not (root / path).is_file()):
            continue
        count = len(OS_TEST.findall((root / path).read_text(encoding='utf-8', errors='replace')))
        limit = AGENTD_PLATFORM_LIMITS.get(path, 0)
        if count > limit:
            found.append((path, f'{count} operating-system tests (sys.platform, os.name, platform.system()), limit '
                                f'{limit}; use agent/agentd/infra/platform/ instead'))
    return found


def argument(call, index, name):
    return next((k.value for k in call.keywords if k.arg == name), call.args[index] if len(call.args) > index else None)


def text_mode(node, default):
    if node is None:
        return default
    return isinstance(node, ast.Constant) and isinstance(node.value, str) and bool(MODE.fullmatch(node.value))


def default_encoding(call, *, subprocess_text):
    named = {k.arg for k in call.keywords}
    # **options may hold the encoding, but not that of a text=True written beside it.
    if "encoding" in named or None in named and "text" not in named:
        return False
    func = call.func
    if isinstance(func, ast.Name):
        return func.id == "open" and len(call.args) < 4 and text_mode(argument(call, 1, "mode"), True)
    if not isinstance(func, ast.Attribute):
        return False
    owner = func.value.id if isinstance(func.value, ast.Name) else None
    if func.attr == "open" and owner not in NOT_TEXT_OPEN:
        return len(call.args) < 3 and text_mode(argument(call, 0, "mode"), True)
    if func.attr == "read_text":
        return not call.args
    if func.attr == "write_text":
        return len(call.args) < 2
    if func.attr == "fdopen" and owner == "os":
        return len(call.args) < 4 and text_mode(argument(call, 1, "mode"), True)
    if func.attr == "TextIOWrapper":
        return len(call.args) < 2
    if func.attr in ("NamedTemporaryFile", "TemporaryFile") and owner == "tempfile":
        return text_mode(argument(call, 0, "mode"), False)
    if subprocess_text and func.attr in SUBPROCESS_TEXT and owner == "subprocess":
        return any(k.arg in ("text", "universal_newlines") and isinstance(k.value, ast.Constant) and k.value.value
                   for k in call.keywords)
    return False


def encoding_violations(root):
    # Child processes may run with the Windows code page even when the test runner uses UTF-8.
    for path in ls_files(root, *PYTHON_DIRS):
        source = root / path
        if not path.endswith('.py') or not source.is_file():
            continue
        if ('/tests/' in path or source.name.startswith('test_')) and not path.startswith(TESTS_TOO):
            continue
        try:
            tree = ast.parse(source.read_bytes(), filename=path)
        except SyntaxError as error:
            yield path, f'syntax error on line {error.lineno}'
            continue
        # QA commands also consume native output in the host locale. Check file I/O there.
        subprocess_text = not path.startswith('tools/qa/')
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and default_encoding(node, subprocess_text=subprocess_text):
                yield path, f'line {node.lineno}: specify a text encoding or use binary mode'


def browser_profile_violations(root):
    for path in ls_files(root):
        if not path.endswith(('.py', '.ts', '.mjs', '.js', '.cjs', '.ps1')) or not (root / path).is_file():
            continue
        text = (root / path).read_text(encoding='utf-8', errors='replace')
        if BROWSER_PROFILE.search(text) and not PASSWORD_TESTED.search(text):
            yield path, ('starts a browser in a user directory of its own: Chrome and Edge log on with an empty password there, and ten '
                         'lock the Windows account, ssh included; make it with new_profile of tools/dev/live_e2e/windows.py')


def violations(root):
    root = Path(root)
    found = []
    seen = {}
    for path in ls_files(root):
        for name in (path, *map(str, PurePosixPath(path).parents)):
            seen.setdefault(name.lower(), set()).add(name)
        if len(path) > MAX_PATH:
            found.append((path, f'path longer than {MAX_PATH} characters ({len(path)})'))
        if ILLEGAL.search(path):
            found.append((path, 'character illegal on Windows'))
        for part in path.split('/'):
            if part.split('.')[0].upper() in RESERVED:
                found.append((path, f'Windows reserved name {part}'))
            if part.endswith('.') or part.endswith(' '):
                found.append((path, f'trailing dot or space in {part}'))
    for group in seen.values():
        if len(group) > 1:
            for path in sorted(group):
                found.append((path, 'differs only by case from ' + ', '.join(sorted(group - {path}))))
    found += agentd_platform_violations(root)
    found += encoding_violations(root)
    found += browser_profile_violations(root)
    attrs = root / '.gitattributes'
    if not attrs.is_file():
        found.append(('.gitattributes', 'missing'))
    elif not re.search(r'^\*\s.*\beol=(lf|crlf)\b', attrs.read_text(encoding='utf-8'), re.MULTILINE):
        found.append(('.gitattributes', 'no eol rule for *'))
    return found


def main(argv):
    root = Path(argv[1]) if len(argv) > 1 else Path(__file__).resolve().parents[2]
    found = violations(root)
    for path, reason in found:
        print(f'{path}: {reason}')
    print(f'XPLAT-GUARD {"FAIL" if found else "PASS"}: {len(found)} violations')
    return 1 if found else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))

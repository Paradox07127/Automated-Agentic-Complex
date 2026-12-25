#!/usr/bin/env python3
"""Runs one profile of tools/qa/suites.json and writes a gate receipt (tools/release/gate_receipt.py).

Usage: gate.py --profile <name> [--checkout <dir>] [--logs <dir>] [--only a,b | --changed <base>] [--no-cache]
--only also runs the suites those require. --changed runs the suites whose paths hold a file changed since <base>, or
modified after it where git ignores the path, and of a suite with modules only the changed test modules and those that name
them; a changed file that no suite and no_suite lists runs the full profile, and no change runs nothing. A text file
("text", and an i18n table with the keys it had) reaches only the suite text. --no-cache reads no stored result.
Prints each suite's result lines in table order, `receipt: <path>` and GATE PASS or GATE FAIL; exits 1 on failure.

suites.json and this machine's own PRIVATE_SUITES_FILE are one table of suites. A profile is the suites with its name in
"tiers" (default ["dev"]) and those they require. Of a suite:
  requires  suites that run before it; when one fails it is skipped
  writes    directories it builds in: two suites that name the same one never run at once
  lock      "gpu": it runs under that lock of this Mac, which the ready suites that need it hold together
  inputs    {file git ignores that it reads: [environment variables that name another in its place]}
  like      takes COPIED from that suite where it has none of its own
  os        the systems it runs on (default macos); "host": "win" runs it through HOST_RUNNER on the Windows host
PLACES suites run at once, those with the longest last run first.
A PASS is reused for the same inputs (cache_keys) from <main checkout>/.local/cache/gate-results/, which all worktrees share.
A suite with modules that fails keeps those that passed there too, and the next run on the same inputs runs the rest.
Locks (tools/platform/fifo_lock.py) are taken in the order gate, gpu, private-build.
"""
import argparse
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
import contextlib
import dataclasses
import datetime
import fnmatch
import functools
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
RUNNER_ROOT = HERE.parents[1]
TOOLS = RUNNER_ROOT / 'tools/release'
sys.path.insert(0, str(TOOLS))
sys.path.insert(0, str(RUNNER_ROOT / 'tools/platform'))
import fifo_lock
import gate_receipt
import release
import source_fingerprint

SUITES_FILE = HERE / 'suites.json'
PRIVATE_SUITES_FILE = RUNNER_ROOT / 'private/gate-suites.json'
HOST_RUNNER = 'private/remote/winhost.py'
NZ = 'FAIL: suite above exited non-zero'
VERDICT = re.compile(r'FAIL|[1-9][0-9]* (failure|failed)')
COPIED = ('paths', 'run', 'modules', 'exclude', 'env', 'parse')
PRIVATE_BUILD = 'private-build'
# In a checkout's own clone of the private repository: its main when the clone was made.
PRIVATE_BASE = 'refs/endfield/base'
PRIVATE_CWD = PRIVATE_SUITES_FILE.parent.name + '/'
SYSTEM = 'windows' if os.name == 'nt' else 'macos'
# Companion's own agentd port; no gate suite may use it.
FORBIDDEN_PORT = '48800'
CACHE_DAYS = 14
DRIFT_LIMIT = 20
# Build output under a path git ignores (private/renderer/core/build): keying on it would change the key on every build.
UNHASHED_DIRS = {*source_fingerprint.EXCLUDED_PARTS, 'build', 'obj', '.venv'}
# Seconds a suite (each module of a suite with modules) may run.
SUITE_TIMEOUT = 1800
# A module of a modules suite is stopped at 10 times its last run, at least MODULE_FLOOR s, at most SUITE_TIMEOUT.
MODULE_FLOOR = 120
JOBS = 6
PLACES = 1 if os.name == 'nt' else min(6, os.cpu_count())
CASE_LINES = 8
RUNNING = set()


@dataclasses.dataclass
class SuiteResult:
    id: str
    lines: list
    status: str
    exit: int
    tests: object = None
    failures: object = None
    skipped: object = None
    seconds: float = 0.0
    log: object = None
    cached: object = None
    build_wait_s: float = 0.0
    # {module: its unittest summary} of the modules that passed, on a whole run of a suite with modules.
    modules: object = None


# Parsers: (suite, output, exit code, module results or None) -> dict(lines, tests, failures, skipped, ok, nz).

def _numbers(pattern, text):
    return [int(m.group(1)) for m in re.finditer(pattern, text)]


def parse_exit(suite, output, code, modules):
    line = suite.get('line') or {}
    text = line.get('pass' if code == 0 else 'fail')
    return dict(lines=[text] if text else [])


def parse_build(suite, output, code, modules):
    parsed = parse_exit(suite, output, code, modules)
    if code != 0:
        parsed['lines'] = output.splitlines()[-20:] + parsed['lines']
    return parsed


def parse_tail1(suite, output, code, modules):
    lines = output.splitlines()[-1:]
    if lines and (swift := re.search(r'^HELPER-MAC: \d+ checks, (\d+) skipped, .*swift test (\d+) tests, (\d+) skipped,', lines[0])):
        return dict(lines=lines, tests=int(swift[2]), skipped=int(swift[1]) + int(swift[3]))
    if lines and (counts := re.fullmatch(r'ELECTRON-[\w-]+ (\d+) passed (\d+) failed (\d+) skipped', lines[0])):
        passed, failed, skipped = map(int, counts.groups())
        return dict(lines=lines, tests=passed + failed + skipped, failures=failed, skipped=skipped,
                    ok=passed > 0 and not failed)
    return dict(lines=lines)


def parse_last_passfail(suite, output, code, modules):
    found = [line for line in output.splitlines() if re.search('PASS|FAIL', line)]
    return dict(lines=found[-1:], ok=bool(found), nz=not found)


def parse_xctest_sum(suite, output, code, modules):
    label, limit = suite['label'], CASE_LINES
    lines, shown, n, f, s, bundle = [], 0, 0, 0, 0, False
    for line in output.splitlines():
        if re.search(r'error: -\[', line) and shown < limit:
            lines.append(f"{label} case: {re.sub(r'^.*error: ', '', line)[:240]}")
            shown += 1
        if re.search(r'Test Suite .*\.xctest. (passed|failed)', line):
            bundle = True
            continue
        if bundle and re.search(r'Executed [0-9]+ tests?', line):
            n += int(re.search(r'Executed ([0-9]+)', line).group(1))
            failed = re.search(r'([0-9]+) failures?', line)
            if failed:
                f += int(failed.group(1))
            skipped = re.search(r'([0-9]+) tests? skipped', line)
            if skipped:
                s += int(skipped.group(1))
            bundle = False
    lines.append(f'{label}: FAIL no tests ran' if n == 0 else f'{label}: {n} tests, {f} failed')
    return dict(lines=lines, tests=n, failures=f, skipped=s)


def parse_unittest_modules(suite, output, code, modules):
    ran = sum(sum(_numbers(r'(?m)^Ran ([0-9]+) tests?', text)) for _, _, text in modules)
    bad = [name for name, rc, _ in modules if rc != 0]
    summaries = '\n'.join(line for _, _, text in modules for line in text.splitlines()
                          if line.startswith(('OK (', 'FAILED (')))
    lines = [suite['line'].format(tests=ran, modules=len(modules))]
    if bad or ran == 0:
        lines.append('failing: ' + ' '.join(bad))
    expected = sum(_numbers(r'expected failures=(\d+)', summaries))
    if expected:
        lines.append(f'expected failures: {expected}')
    return dict(lines=lines, tests=ran, ok=not bad and ran > 0,
                failures=sum(_numbers(r'(?:\(|, )(?:failures|errors|unexpected successes)=(\d+)', summaries)),
                skipped=sum(_numbers(r'skipped=(\d+)', summaries)))


def parse_checks(suite, output, code, modules):
    """The last count line after the first failing cases; without one, the output's tail (a failed build)."""
    label, lines = suite['label'], output.splitlines()
    found = [line for line in lines if re.fullmatch(rf'{re.escape(label)}: [0-9]+ checks, [0-9]+ failed', line)][-1:]
    if not found:
        return dict(lines=lines[-20:] + [f'{label}: FAIL no checks ran'], ok=False)
    checks, failed = map(int, re.findall(r'[0-9]+', found[0][len(label):]))
    cases = [line for line in lines if line.startswith('FAIL ')][:CASE_LINES]
    return dict(lines=cases + found, tests=checks, failures=failed, ok=checks > 0)


def _count(output, word, pattern):
    last = [line for line in output.splitlines() if re.search(pattern, line)][-1:]
    found = re.search(rf'([0-9]+) {word}', last[0]) if last else None
    return int(found.group(1)) if found else 0


def _counted(passed_pattern, failed_pattern, suite, output, code, modules):
    passed, failed = _count(output, 'passed', passed_pattern), _count(output, 'failed', failed_pattern)
    return dict(lines=[suite['line'].format(passed=passed, failed=failed)], tests=passed, failures=failed)


def parse_host_link(suite, output, code, modules):
    lines = output.splitlines()
    return dict(lines=[line for line in lines if line.startswith('FAIL ')] + lines[-1:])


def parse_remote(suite, output, code, modules):
    try:
        done = {s['id']: s for s in json.loads(output.splitlines()[-1])['suites']}[suite['id']]
    except (IndexError, ValueError, KeyError, TypeError):
        return dict(lines=output.splitlines()[-20:] + [f'{suite["id"]}: FAIL no result from the Windows host'], ok=False)
    return dict(lines=done['lines'], tests=done['tests'], failures=done['failures'], skipped=done['skipped'],
                ok=done['status'] == 'PASS')


PARSERS = dict(exit=parse_exit, tail1=parse_tail1, last_passfail=parse_last_passfail,
               xctest_sum=parse_xctest_sum, checks=parse_checks,
               unittest_modules=parse_unittest_modules,
               vitest_count=functools.partial(_counted, r'^ +Tests +[0-9]', r'^ +Tests +[0-9]'),
               playwright_count=functools.partial(_counted, r'^ +[0-9]+ passed', r'^ +[0-9]+ failed'),
               host_link=parse_host_link, build=parse_build,
               remote=parse_remote)
NZ_PARSERS = {'tail1', 'last_passfail', 'xctest_sum', 'host_link'}


def suites_files():
    return [SUITES_FILE] + ([PRIVATE_SUITES_FILE] if PRIVATE_SUITES_FILE.parent.is_dir() else [])


def load_suites(path=SUITES_FILE, private=PRIVATE_SUITES_FILE):
    doc = json.loads(Path(path).read_text(encoding='utf-8'))
    if Path(private).parent.is_dir():
        own = json.loads(Path(private).read_text(encoding='utf-8'))['suites']
        if both := own.keys() & doc['suites'].keys():
            raise ValueError(f'{private}: {", ".join(sorted(both))} is already in {path}')
        doc['suites'].update(own)
    if FORBIDDEN_PORT in json.dumps(doc):
        raise ValueError(f'{path}: port {FORBIDDEN_PORT} is Companion\'s; gate suites may not use it')
    for sid, suite in doc['suites'].items():
        base = doc['suites'][suite['like']] if 'like' in suite else {}
        suite.update({key: base[key] for key in COPIED if key in base and key not in suite}, id=sid)
    return doc


def profiles(doc):
    return sorted({name for suite in doc['suites'].values() for name in suite.get('tiers', ['dev'])})


def receipt_path(lines):
    return next((line[len('receipt: '):] for line in reversed(lines) if line.startswith('receipt: ')), None)


def red_suites(receipt):
    return [s['id'] for s in receipt.get('suites', []) if s.get('status') == 'FAIL']


def profile_suites(doc, name):
    """The ids of the profile's suites, in table order."""
    found = with_requires(doc['suites'], {sid for sid, suite in doc['suites'].items() if name in suite.get('tiers', ['dev'])})
    return [sid for sid in doc['suites'] if sid in found]


def _under(path, entries):
    """Entries ending in / are directories; the others are files."""
    return any(path == entry or (entry.endswith('/') and path.startswith(entry)) for entry in entries)


TESTS = re.compile(r'(?:.*?/)?[Tt]ests/')


def reads(suite, path):
    """Whether path is an input of the suite. A file in a tests/ directory is one only of a suite with a path in there."""
    tests = TESTS.match(path)
    return _under(path, [entry for entry in suite.get('paths', ()) if not tests or entry.startswith(tests[0]) or entry == path]) \
        and not any(path.startswith(pattern) if pattern.endswith('/') else fnmatch.fnmatchcase(path, pattern)
                    for pattern in suite.get('exclude', ()))


IMAGES = ('.png', '.jpg', '.jpeg', '.gif', '.webp')


def reworded(repo, base, changed):
    """The changed i18n tables that have the keys they had at base, and their generated types when all of them do."""
    def keys(node):
        return {key: keys(value) for key, value in node.items()} if isinstance(node, dict) else None

    def table(text):
        try:
            return keys(json.loads(text))
        except ValueError:
            return None
    tables = [path for path in changed if re.fullmatch(r'protocol/i18n/[^/]+/[^/]+\.json', path)]
    base = git(repo, 'merge-base', base, 'HEAD')
    same = {path for path in tables if (old := table(git(repo, 'show', f'{base}:{path}'))) is not None
            and Path(repo, path).is_file() and table(Path(repo, path).read_text(encoding='utf-8')) == old}
    return same | ({'protocol/i18n/resources.d.ts'} if tables and len(same) == len(tables) else set())


def select(doc, changed, profile=None, reworded=()):
    """(ids of the suites the changed files reach and require, None) or (None, why the full profile runs)."""
    for path in changed:
        if path in ('tools/qa/suites.json', 'private/gate-suites.json') or _under(path, doc.get('full_on', [])):
            return None, f'{path} changes the gate'
    suites = doc['suites']
    picked = {sid for sid, suite in suites.items() if 'paths' not in suite or '.' in suite['paths']}
    for path in changed:
        if path in reworded or _under(path, doc.get('text', [])) or Path(path).name.startswith('README'):
            picked.add('text')
            continue
        hit = {sid for sid, suite in suites.items() if reads(suite, path)}
        # An image outside every suite's paths is a screenshot a session left, not an input.
        if not hit and not _under(path, doc.get('no_suite', [])) and not path.lower().endswith(IMAGES):
            return None, f"{path} is in no suite's paths"
        picked |= hit
    if profile is not None:
        picked &= set(profile_suites(doc, profile))
    return with_requires(suites, picked), None


def with_requires(suites, picked):
    picked, todo = set(picked), list(picked)
    while todo:
        for need in suites[todo.pop()].get('requires', []):
            if need not in picked:
                picked.add(need)
                todo.append(need)
    return picked


def private_changes(repo, doc, base):
    """The git-ignored files under the suite paths modified after base's commit time. In a checkout's own clone of the private
    repository, what differs from the main it was cloned at."""
    since = int(git(repo, 'show', '-s', '--format=%ct', base))
    paths = {path for suite in doc['suites'].values() for path in suite.get('paths', [])}
    # check-ignore refuses a path beyond a symbolic link, and a worktree's ignored top directory is one.
    tops = sorted({path.split('/', 1)[0] for path in paths})
    ignored = set(subprocess.run(['git', '-C', str(repo), 'check-ignore', '--no-index', '--stdin'], input='\n'.join(tops),
                                 capture_output=True, text=True, encoding='utf-8', errors='replace').stdout.split())
    entries = sorted(path for path in paths if path.split('/', 1)[0] in ignored)
    found = set()
    own = Path(repo, 'private')
    if (own / '.git').exists() and not own.is_symlink() and git(own, 'rev-parse', '--verify', '-q', PRIVATE_BASE):
        # A landing gives the files of the live copy, and so of a clone, a later time than main's commit has.
        entries = [entry for entry in entries if entry.split('/', 1)[0] != own.name]
        for listed in (['diff', '--name-only', '--no-renames', PRIVATE_BASE], ['ls-files', '--others', '--exclude-standard']):
            found.update(f'{own.name}/{path}' for path in git(own, *listed).splitlines() if path)
    for entry in entries:
        root = Path(repo, entry)
        if root.is_file() and root.stat().st_mtime > since:
            found.add(entry)
        for directory, dirnames, filenames in os.walk(root):
            dirnames[:] = [name for name in dirnames if name not in UNHASHED_DIRS]
            for name in filenames:
                path = Path(directory, name)
                if name != '.DS_Store' and path.is_file() and path.stat().st_mtime > since:
                    found.add(path.relative_to(repo).as_posix())
    return found


def fill(text, ctx):
    for key, value in ctx.items():
        text = text.replace('{' + key + '}', str(value))
    return text


def command(suite, ctx):
    argv = [fill(arg, ctx) for arg in suite['run']]
    return ['nice', '-n', '10', *argv] if suite.get('nice') else argv


def delegated(suite):
    if suite.get('host') != 'win' or os.name == 'nt':
        return suite
    rest = {key: value for key, value in suite.items() if key not in ('modules', 'cwd', 'env', 'nice', 'line')}
    return dict(rest, os=[SYSTEM], writes=['the Windows host'], run=[sys.executable, '-I', '{repo}/' + HOST_RUNNER, 'test', '--checkout', '{repo}',
                           suite['id']], parse='remote')


def run_command(argv, cwd, env, log, timeout):
    """(exit code, output); a timeout sends SIGABRT first, so that faulthandler logs each thread's stack, and returns 124."""
    log.parent.mkdir(parents=True, exist_ok=True)
    with open(log, 'wb') as stream:
        process = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=stream,
                                   stderr=subprocess.STDOUT, start_new_session=True)
        RUNNING.add(process.pid)
        try:
            code = process.wait(timeout)
        except subprocess.TimeoutExpired:
            stream.write(f'\ngate: timed out after {timeout} s\n'.encode())
            stream.flush()
            if os.name == 'nt':
                subprocess.run(['taskkill', '/T', '/F', '/PID', str(process.pid)], capture_output=True)
            else:
                os.killpg(process.pid, signal.SIGABRT)
                with contextlib.suppress(subprocess.TimeoutExpired):
                    process.wait(5)
                with contextlib.suppress(ProcessLookupError, PermissionError):
                    os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            code = 124
        finally:
            RUNNING.discard(process.pid)
    return code, log.read_text(errors='replace', encoding='utf-8')


def kill_running():
    """Kills the suites running now, each in a session a signal to gate.py's group does not reach."""
    for pid in list(RUNNING):
        with contextlib.suppress(ProcessLookupError, PermissionError):  # Darwin: EPERM for a group of zombies only
            os.killpg(pid, signal.SIGKILL)


def stopped(signum, _frame):
    kill_running()
    os._exit(128 + signum)


def on_stop(handler):
    for name in ('SIGTERM', 'SIGHUP'):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), handler)


def module_names(suite, ctx):
    """[(log name, directory, module file)] for a suite that runs one unittest process per module."""
    spec, found = suite['modules'], []
    for relative in spec['dirs']:
        directory = Path(ctx['repo']) / relative
        for path in sorted(directory.glob('*.py')):
            if any(fnmatch.fnmatch(path.name, p) for p in spec['patterns']):
                name = path.name if len(spec['dirs']) == 1 else f'{directory.name}/{path.name}'
                found.append((name, directory, path.name))
    return found


def select_test_modules(suite, repo, changed):
    """Narrows a dev run to the changed test modules and the tests that name them; any other changed input keeps all."""
    if '.' in suite.get('paths', ()) or suite.get('host'):
        return
    touched = {p for p in changed if reads(suite, p)}
    if not touched:
        return
    if globs := suite.get('test_files'):
        # These runners take paths relative to cwd. A skip, a deletion or a test others import keeps the whole suite.
        files = [repo / p for p in sorted(touched)]
        if any(not any(Path(p).parent == Path(pattern).parent and fnmatch.fnmatchcase(p, pattern)
                       for pattern in globs) for p in touched):
            return
        if any(not p.is_file() or not re.fullmatch(r'[\w.-]+', p.name)
               or re.search(r'\b(?:skip|todo)\b', p.read_text(encoding='utf-8')) for p in files):
            return
        names = {p.stem for p in files}
        for folder in {repo / Path(pattern).parent for pattern in globs}:
            for other in folder.rglob('*.ts*'):
                if other not in files and other.is_file():
                    text = other.read_text(encoding='utf-8')
                    if any(name in text for name in names):
                        return
        suite['run'] = [*suite['run'], *(p.relative_to(repo / suite['cwd']).as_posix() for p in files)]
        return
    spec = suite.get('modules')
    if not spec:
        return
    directories = {repo / d for d in spec['dirs']}
    if any((repo / p).parent not in directories for p in touched):
        return
    files = {directory / name for _, directory, name in module_names(suite, {'repo': repo})}
    if not {repo / p for p in touched} <= files or len({p.name for p in files}) != len(files):
        return
    selected = {Path(p).stem for p in touched}
    consumers = {}
    for directory in directories:
        for path in directory.rglob('*.py'):
            for name in set(re.findall(r'\btest_\w+', path.read_text(encoding='utf-8'))):
                consumers.setdefault(name, set()).add(path)
    todo = list(selected)
    while todo:
        for path in consumers.get(todo.pop(), ()):
            if path not in files:
                return
            if path.stem not in selected:
                selected.add(path.stem)
                todo.append(path.stem)
    if len(selected) < len(files):
        suite['modules'] = dict(spec, patterns=sorted(name + '.py' for name in selected))
        suite['partial_modules'] = True


def suite_environ():
    """os.environ without the release profile: it picks the fingerprint only, and suites test the checkout's own profile."""
    return {k: v for k, v in os.environ.items() if k != release.PROFILE_ENV}


def alone(suite):
    """What no other suite may use while this one runs. A waiter for PRIVATE_BUILD or the gpu lock would only fill a place."""
    return {*suite.get('writes', ()), *([PRIVATE_BUILD] if suite.get('cwd', '').startswith(PRIVATE_CWD) else ()),
            *([suite['lock']] if 'lock' in suite else ())}


@contextlib.contextmanager
def private_build(suite, ctx):
    if os.name == 'nt' or not (suite.get('cwd', '').startswith(PRIVATE_CWD) or suite.get('build_inputs')):
        yield 0.0
        return
    repo = Path(ctx['repo'])
    with fifo_lock.held(PRIVATE_BUILD, f'gate {suite["id"]} {repo}', cache_dir(repo).parent) as waited:
        yield round(waited, 1)


def run_suite(suite, ctx, passed=None):
    # The probe runs on a copy of the build, so that other worktrees can rebuild meanwhile.
    if not (inputs := suite.get('build_inputs')):
        with private_build(suite, ctx) as waited:
            result = run_one(suite, ctx, passed or {})
            result.build_wait_s = waited
            return result
    with tempfile.TemporaryDirectory(dir=ctx['logs']) as root:
        with private_build(suite, ctx) as waited:
            try:
                for name in inputs:
                    target = Path(root, name)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(Path(ctx['repo'], name), target)
            except OSError as error:
                log = f'{suite["id"]}.log'
                message = f'{suite["id"]}: failed to stage build inputs: {error}'
                Path(ctx['logs'], log).write_text(message + '\n', encoding='utf-8')
                return SuiteResult(suite['id'], [message], 'FAIL', 1, log=log, build_wait_s=waited)
        probe = dict(suite, run=[*suite['run'], root])
        return dataclasses.replace(run_one(probe, ctx, {}), build_wait_s=waited)


def c_headers(package):
    """The C headers the package's and its local dependencies' module maps name, with those they include by quoted name."""
    seen, todo, headers = set(), [Path(package).resolve()], set()
    while todo:
        root = todo.pop()
        if root in seen:
            continue
        seen.add(root)
        manifest = root / 'Package.swift'
        if manifest.is_file():
            todo += [(root / path).resolve() for path in re.findall(r'\.package\(\s*path:\s*"([^"]+)"', manifest.read_text(encoding='utf-8'))]
        for directory, dirs, files in os.walk(root):
            dirs[:] = [name for name in dirs if name != '.build']
            if 'module.modulemap' in files:
                text = Path(directory, 'module.modulemap').read_text(encoding='utf-8')
                headers |= {Path(directory, name).resolve() for name in re.findall(r'header\s+"([^"]+)"', text)}
    todo = list(headers)
    while todo:
        header = todo.pop()
        for name in re.findall(r'#\s*include\s+"([^"]+)"', header.read_text(errors='replace', encoding='utf-8')):
            included = (header.parent / name).resolve()
            if included.is_file() and included not in headers:
                headers.add(included)
                todo.append(included)
    return sorted(headers)


def fresh_swift_build(suite, cwd):
    """Empties the --scratch-path when those headers changed: SwiftPM would keep Swift objects with old struct layouts."""
    run = suite['run']
    if run[0] != 'swift' or '--scratch-path' not in run:
        return
    scratch = cwd / run[run.index('--scratch-path') + 1]
    digest = hashlib.sha256()
    package = cwd / run[run.index('--package-path') + 1] if '--package-path' in run else cwd
    for header in c_headers(package):
        digest.update(str(header).encode() + b'\0' + header.read_bytes())
    stamp = scratch / 'c-headers.sha256'
    if stamp.is_file() and stamp.read_text(encoding='utf-8') == digest.hexdigest():
        return
    shutil.rmtree(scratch, ignore_errors=True)
    scratch.mkdir(parents=True)
    stamp.write_text(digest.hexdigest(), encoding='utf-8')


def run_one(suite, ctx, passed):
    """passed: {module: summary} of a run on the same inputs; those modules count as run."""
    start = time.time()
    logs = Path(ctx['logs'])
    env = dict(suite_environ(), AGENTD_PYTHON=ctx['agentd_python'])
    env.update({key: fill(value, ctx) for key, value in suite.get('env', {}).items()})
    if ctx.get('fresh'):
        env['AAC_NPM_FORCE'] = '1'
    timeout, modules = SUITE_TIMEOUT, None
    if 'modules' in suite:
        def one(entry):
            name, directory, module = entry
            begun = time.monotonic()
            limit = min(timeout, max(MODULE_FLOOR, 10 * last.get(name, timeout)))
            code, text = run_command(command(suite, dict(ctx, module=module)), directory, env,
                                     logs / suite['id'] / f'{name}.log', limit)
            return name, code, text, round(time.monotonic() - begun, 1)
        names = module_names(suite, ctx)
        stored = module_seconds(Path(ctx['repo']), suite['id'])
        try:
            last = json.loads(stored.read_text(encoding='utf-8'))
        except (FileNotFoundError, ValueError):
            last = {}
        # Longest first by the last run, a module it did not run first of all, so that no long one starts last.
        order = sorted((entry for entry in names if entry[0] not in passed), key=lambda entry: -last.get(entry[0], float('inf')))
        with ThreadPoolExecutor(suite.get('jobs', JOBS)) as pool:
            ran = {name: rest for name, *rest in pool.map(one, order)}
        modules = [(name, *ran[name][:2]) if name in ran else (name, 0, passed[name]) for name, _, _ in names]
        stored.parent.mkdir(parents=True, exist_ok=True)
        partial = stored.with_suffix(f'.{os.getpid()}.tmp')
        durations = {name: rest[2] for name, rest in ran.items()}
        if suite.get('partial_modules') or passed:
            durations = {**last, **durations}
        partial.write_text(json.dumps(durations, indent=1) + '\n', encoding='utf-8')
        os.replace(partial, stored)
        code, output, log = max([rc for _, rc, _ in modules], default=0), '', f'{suite["id"]}/'
    else:
        log = f'{suite["id"]}.log'
        cwd = Path(ctx['repo']) / fill(suite.get('cwd', '.'), ctx)
        fresh_swift_build(suite, cwd)
        code, output = run_command(command(suite, ctx), cwd, env, logs / log, timeout)
    result = evaluate(suite, output, code, modules)
    if code == 124 and modules is None:
        result.lines.append(f'{suite["id"]}: FAIL timed out after {timeout} s')
        result.status = 'FAIL'
    if modules and result.status == 'FAIL' and not suite.get('partial_modules'):
        summaries = {name: '\n'.join(re.findall(r'(?m)^(?:Ran \d+ tests?|OK\b).*', text)) for name, rc, text in modules if rc == 0}
        # A skip over max_skipped is what failed the suite, so that module runs again.
        result.modules = {name: text for name, text in summaries.items() if 'max_skipped' not in suite or 'skipped=' not in text}
    result.seconds, result.log = round(time.time() - start, 1), log
    return result


def evaluate(suite, output, code, modules=None):
    parsed = PARSERS[suite['parse']](suite, output, code, modules)
    lines = list(parsed['lines'])
    tests, skipped = parsed.get('tests'), parsed.get('skipped')
    if skipped is not None and skipped > suite.get('max_skipped', skipped):
        lines[-1] += f', {skipped} skipped > max {suite["max_skipped"]}'
    if suite['parse'] in NZ_PARSERS and (code != 0 or parsed.get('nz')):
        lines.append(NZ)
    passed = (code == 0 and parsed.get('ok', True) and not any(VERDICT.search(line) for line in lines)
              and (tests or 0) >= suite.get('min_tests', 0)
              and (skipped or 0) <= suite.get('max_skipped', skipped or 0))
    return SuiteResult(suite['id'], lines, 'PASS' if passed else 'FAIL', code, tests, parsed.get('failures'), skipped)


def plan(doc, profile, only=None, only_reason='not in --only'):
    """([the profile's suites to run here], [{id, reason} of its others])"""
    run, skipped = [], []
    for sid in profile_suites(doc, profile):
        suite = delegated(doc['suites'][sid])
        if only is not None and sid not in only:
            skipped.append(dict(id=sid, reason=only_reason))
        elif SYSTEM not in suite.get('os', ['macos']):
            skipped.append(dict(id=sid, reason=f'not on {SYSTEM}'))
        else:
            run.append(suite)
    return run, skipped


def last_seconds(folder, sid):
    """How long the newest stored PASS of the suite took; a suite without one counts as the longest."""
    # Another run's store_results may delete a file at any moment.
    with contextlib.suppress(FileNotFoundError):
        if newest := max((folder / sid).glob('*[0-9a-f].json'), key=lambda path: path.stat().st_mtime, default=None):
            return json.loads(newest.read_text(encoding='utf-8'))['seconds']
    return float('inf')


def run_suites(suites, ctx, hits=None, finished=lambda result: None, passed=None):
    """({id: SuiteResult}, {id: the failed or skipped suite it requires}) of the suites, hits (cache_hits) among them; passed:
    passed_modules. finished gets each result as it ends."""
    results, skipped, passed, repo = dict(hits or {}), {}, passed or {}, Path(ctx['repo'])
    ids = {suite['id'] for suite in suites}
    needs = {suite['id']: [need for need in suite.get('requires', ()) if need in ids] for suite in suites}
    left = [suite for suite in suites if suite['id'] not in results]
    last = {suite['id']: last_seconds(cache_dir(repo), suite['id']) for suite in left}
    left.sort(key=lambda suite: -last[suite['id']])
    running = {}

    def run(batch):
        lock = batch[0].get('lock')
        with fifo_lock.held(lock, f'gate {" ".join(suite["id"] for suite in batch)}', cache_dir(repo).parent) \
                if lock else contextlib.nullcontext():
            for suite in batch:
                result = run_suite(suite, ctx, passed.get(suite['id']))
                finished(result)
                yield result
    with ThreadPoolExecutor(PLACES) as pool:
        while left or running:
            for suite in list(left):
                failed = [need for need in needs[suite['id']]
                          if need in skipped or need in results and results[need].status == 'FAIL']
                if failed:
                    skipped[suite['id']] = failed[0]
                    left.remove(suite)
            ready = [suite for suite in left if all(need in results for need in needs[suite['id']])]
            for suite in ready:
                busy = set().union(*(alone(other) for batch in running.values() for other in batch))
                if suite in left and len(running) < PLACES and not alone(suite) & busy:
                    batch = [other for other in ready if other.get('lock') == suite['lock'] and not alone(other) & busy] \
                        if 'lock' in suite else [suite]
                    left = [other for other in left if other not in batch]
                    running[pool.submit(lambda batch=batch: list(run(batch)))] = batch
            if running:
                for future in wait(running, return_when=FIRST_COMPLETED)[0]:
                    del running[future]
                    results.update((result.id, result) for result in future.result())
    return results, skipped


def git(root, *args):
    return subprocess.run(['git', '-C', str(root), *args], capture_output=True, text=True,
                          encoding='utf-8', errors='replace').stdout.strip()


def is_worktree(root, checkout):
    """Whether checkout is a listed worktree of root's repository; in a plain directory there, git acts on root."""
    query = ('rev-parse', '--path-format=absolute', '--git-common-dir')
    top, listed = git(checkout, 'rev-parse', '--show-toplevel'), git(root, 'worktree', 'list', '--porcelain').splitlines()
    return bool(top) and not checkout.is_symlink() and Path(top).resolve() == checkout.resolve() \
        and Path(git(checkout, *query)).resolve() == Path(git(root, *query)).resolve() \
        and checkout.resolve() in {Path(line[9:]).resolve() for line in listed if line.startswith('worktree ')}


def first_line(argv):
    try:
        return (subprocess.run(argv, capture_output=True, text=True, encoding='utf-8', errors='replace',
                               timeout=60).stdout.strip().splitlines() or ['none'])[0]
    except (OSError, subprocess.TimeoutExpired):
        return 'none'


def sha256(*paths):
    result = hashlib.sha256()
    for path in paths:
        result.update(Path(path).read_bytes())
    return result.hexdigest()


def utc(moment):
    return moment.strftime('%Y-%m-%dT%H:%M:%SZ')


def toolchain():
    return dict(python=platform.python_version(), node=first_line(['node', '--version']),
                swift=first_line(['swift', '--version']))


def main_checkout(repo):
    common = git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')
    return Path(common).parent if common else Path(repo)


def cache_dir(repo):
    """<main checkout>/.local/cache/gate-results: the main checkout and its worktrees share one cache."""
    return main_checkout(repo) / '.local/cache/gate-results'


def module_seconds(repo, sid):
    return cache_dir(repo).parent / 'gate-module-seconds' / f'{sid}.json'


@contextlib.contextmanager
def checkout_lock(repo, profile):
    """Holds repo's own lock, then a gate slot, or for a win- profile the Windows host; yields the seconds it queued."""
    if os.name == 'nt':
        # fifo_lock.alive's os.kill(pid, 0) would terminate the holder there.
        yield 0.0
        return
    root = main_checkout(repo)
    directory = root / '.local/cache'
    label = f'gate {profile} {repo.relative_to(root) if repo.is_relative_to(root) else repo}'
    # Two runs of one checkout would share its node_modules and build outputs.
    own = 'checkout-' + hashlib.sha256(str(repo).encode()).hexdigest()[:16]
    told = []

    def tell(name):
        def told_once(_text):
            if not told:
                told.append(True)
                print(f'GATE QUEUE: waiting for {", ".join(h["label"] for h in fifo_lock.holders(name, directory))}',
                      flush=True)
        return told_once
    slots = 'runner-win' if profile.startswith('win-') else 'gate'
    with fifo_lock.held(own, label, directory, tell(own)) as mine, \
            fifo_lock.held(slots, label, directory, tell(slots)) as queued:
        if slots == 'runner-win':
            # HOST_RUNNER, run by the suites, takes that lock unless its caller holds it.
            os.environ[fifo_lock.variable(slots)] = '1'
        yield mine + queued


def blobs(repo, entries, known=None, digests=None):
    """{path: id} of the files under entries: git's blob id, or the sha256 where git ignores them."""
    listed = subprocess.run(['git', '-C', str(repo), 'ls-files', '-z', '-c', '-o', '--exclude-standard', '--', *entries],
                            capture_output=True, check=True).stdout.decode().split('\0')
    paths = sorted({path for path in listed if path and _under(path, entries) and Path(repo, path).is_file()})
    found = blob_ids(repo, paths, known or {})
    digest = source_fingerprint.remembered(digests)
    for entry in entries:
        if any(_under(path, [entry]) for path in paths):
            continue
        root = Path(repo, entry)
        if root.is_file():
            found[entry] = digest(root)
        for directory, dirnames, filenames in os.walk(root):
            dirnames[:] = [name for name in dirnames if name not in UNHASHED_DIRS]
            for name in filenames:
                path = Path(directory, name)
                if name != '.DS_Store' and path.is_file():
                    found[path.relative_to(repo).as_posix()] = digest(path)
    return dict(sorted(found.items()))


def blob_ids(repo, paths, known):
    rest = [path for path in paths if path not in known]
    read = subprocess.run(['git', '-C', str(repo), 'hash-object', '--stdin-paths'], input=''.join(p + '\n' for p in rest),
                          capture_output=True, text=True, encoding='utf-8', errors='replace',
                          check=True).stdout.split() if rest else []
    return {**{path: known[path] for path in paths if path in known}, **dict(zip(rest, read))}


def clean_index(repo):
    """{path: blob id} of the tracked files when the tree is clean, so that none need be read for its id; else None."""
    if subprocess.run(['git', '--no-optional-locks', '-C', str(repo), 'status', '--porcelain', '-z',
                       '--untracked-files=all'], capture_output=True, check=True).stdout:
        return None
    staged = subprocess.run(['git', '-C', str(repo), 'ls-files', '-s', '-z'], capture_output=True,
                            check=True).stdout.decode()
    # Mode, id, stage, then the path after a tab; a symbolic link's id is not that of the file it names.
    return {path: meta.split()[1] for meta, path in (line.split('\t', 1) for line in staged.split('\0') if line)
            if meta.startswith(('100644 ', '100755 '))}


def read_inputs(repo, suite, digest):
    """[[path, digest or None]] of the suite's inputs, in repo and where its private directory is really, which some tests start from."""
    paths = [root / path for path in suite.get('inputs', {}) for root in dict.fromkeys([repo, (repo / 'private').resolve().parent])]
    paths += [repo / suite.get('cwd', '.') / os.environ[name] for names in suite.get('inputs', {}).values()
              for name in names if os.environ.get(name)]
    return [digest(path) if path.is_file() else None for path in paths]


def private_test_files(repo):
    root = repo / 'private'
    for directory, dirs, names in os.walk(root):
        dirs[:] = [name for name in dirs if name != '.git' and name not in UNHASHED_DIRS]
        for name in fnmatch.filter(names, 'test_*.py'):
            path = Path(directory, name)
            if path.is_file():
                yield path.relative_to(repo).as_posix()


def cache_keys(doc, suites, repo, ctx, tools, *, inputs=None, index=None, digests=None, host=False):
    """{suite id: key} of those of suites whose PASS may be reused, the ones with paths; host: the Windows host sees none of the environment."""
    resolved = {suite['id']: suite for suite in suites}
    suites = [suite for suite in suites if suite.get('paths') and (host or not suite.get('host'))]
    if not suites:
        return {}
    needed, todo = {}, list(suites)
    while todo:
        suite = todo.pop()
        if suite['id'] not in needed:
            needed[suite['id']] = suite
            todo += [resolved.get(sid, doc['suites'][sid]) for sid in suite.get('requires', [])]
    # git lists no private file: those key by name only, and the suites that run them cover their contents.
    known, tracked = dict(index or {}), {}
    if any('.' in suite.get('paths', []) for suite in needed.values()):
        listing = subprocess.check_output(['git', '-C', str(repo), 'ls-files', '-z', '-c', '-o', '--exclude-standard'])
        names = [name for name in listing.decode().split('\0') if name]
        known.update(blob_ids(repo, [name for name in names if Path(repo, name).is_file()], known))
        tracked = {name: known.get(name) for name in names}
        if (repo / 'private').is_dir():
            tracked.update(dict.fromkeys(private_test_files(repo), True))
            tracked.update({path: (repo / path).exists() for suite in doc['suites'].values()
                            for path in suite.get('paths', []) if Path(path).parts[:1] == ('private',)})
    files = blobs(repo, sorted({path for suite in needed.values() for path in suite.get('paths', []) if path != '.'}),
                  known, digests)
    # The interpreter, not its path: each checkout's agent/.venv path differs, and a path would keep checkouts apart.
    env = {} if host else dict(suite_environ(), AGENTD_PYTHON=os.path.realpath(ctx['agentd_python']))
    common = dict(gate=sorted(blobs(repo, doc.get('full_on', []), known, digests).items()), tools=tools,
                  runner=sha256(Path(__file__).resolve(), Path(source_fingerprint.__file__), Path(gate_receipt.__file__)),
                  env=sorted((k, v) for k, v in env.items() if k.startswith('AAC_') or k == 'AGENTD_PYTHON'))
    if inputs is not None:
        inputs.update(files=files, tracked=tracked, gate=dict(common['gate']))
    digest = source_fingerprint.remembered(digests)
    own = {sid: hashlib.sha256(json.dumps(dict(
                common, suite=suite, tracked=tracked if '.' in suite.get('paths', []) else None,
                inputs=read_inputs(repo, suite, digest), files=[[p, b] for p, b in files.items() if reads(suite, p)]),
                sort_keys=True).encode()).hexdigest()
           for sid, suite in needed.items()}

    def key(sid):
        return hashlib.sha256(json.dumps([own[sid], [key(need) for need in sorted(needed[sid].get('requires', []))]])
                              .encode()).hexdigest()
    return {suite['id']: key(suite['id']) for suite in suites}


def stored_entries(keys, folder, suffix):
    """{suite id: what its <key><suffix> holds} of the files there are."""
    found = {}
    for sid, key in keys.items():
        # Another run's store_results may delete it at any moment.
        with contextlib.suppress(FileNotFoundError):
            found[sid] = json.loads((folder / sid / f'{key}{suffix}').read_text(encoding='utf-8'))
    return found


def passed_modules(keys, folder):
    """{suite id: {module: summary}} of the modules that passed in the last run under the key, which failed."""
    return stored_entries(keys, folder, '.modules.json')


def cache_hits(suites, keys, folder):
    """{suite id: SuiteResult} of the stored results to reuse; a suite that another suite to run requires runs too."""
    stored = stored_entries(keys, folder, '.json')
    while needed := {need for s in suites if s['id'] not in stored for need in s.get('requires', [])} & set(stored):
        for sid in needed:
            del stored[sid]
    return {sid: SuiteResult(sid, entry['lines'], 'PASS', 0, entry['tests'], entry['failures'], entry['skipped'],
                             cached=dict(key=keys[sid], from_checkout=entry['checkout'],
                                         from_started_at=entry['started_at'], seconds=entry['seconds']))
            for sid, entry in stored.items()}


def store_results(results, keys, folder, origin, store):
    """Deletes the stored PASS of each suite that failed under its key, and stores the new PASS, or the modules that passed,
    of those in store."""
    for result in results:
        if result.id not in keys or result.cached:
            continue
        path = folder / result.id / f'{keys[result.id]}.json'
        if result.status != 'PASS':
            path.unlink(missing_ok=True)
            path = path.with_suffix('.modules.json')
            path.unlink(missing_ok=True)
        if result.id in store and (result.status == 'PASS' or result.modules is not None):
            path.parent.mkdir(parents=True, exist_ok=True)
            # Other worktrees read the same folder; a reader sees the old file or the whole new one.
            partial = path.with_suffix(f'.{os.getpid()}.tmp')
            entry = result.modules if result.status != 'PASS' else dict(dataclasses.asdict(result), **origin)
            partial.write_text(json.dumps(entry, indent=1) + '\n', encoding='utf-8')
            os.replace(partial, path)
            for old in path.parent.glob('*.json'):
                # Another run may have removed it since the glob.
                with contextlib.suppress(FileNotFoundError):
                    if time.time() - old.stat().st_mtime > CACHE_DAYS * 86400:
                        old.unlink()


def main(argv=None):
    clock = time.monotonic()
    on_stop(stopped)
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--profile')
    parser.add_argument('--checkout', type=Path, default=RUNNER_ROOT)
    parser.add_argument('--logs', type=Path)
    parser.add_argument('--only')
    parser.add_argument('--changed', metavar='BASE')
    parser.add_argument('--no-cache', action='store_true', help='read no stored suite result (still store new ones)')
    args = parser.parse_args(argv)
    if args.only and args.changed:
        parser.error('--only and --changed exclude each other')
    repo = args.checkout.resolve()
    # The plan and the cache keys read the sources the run tests, so they wait for the lock with it.
    with checkout_lock(repo, args.profile) as queued:
        doc = load_suites()
        if args.profile not in profiles(doc):
            parser.error(f'--profile must be one of {", ".join(profiles(doc))}')
        named = set(args.only.split(',')) if args.only else set()
        only = with_requires(doc['suites'], named & set(doc['suites'])) | named if args.only else None
        selection = None
        if args.changed:
            def listing(*git_args):
                done = subprocess.run(['git', '-C', str(repo), *git_args], capture_output=True, text=True,
                                      encoding='utf-8', errors='replace')
                if done.returncode:
                    parser.error(f'--changed: git {" ".join(git_args)} failed: {done.stderr.strip()}')
                return done.stdout

            changed_files = sorted({path for output in (listing('diff', '--name-only', '--no-renames', f'{args.changed}...HEAD'),
                                                        listing('diff', '--name-only', '--no-renames', 'HEAD'),
                                                        listing('ls-files', '--others', '--exclude-standard'))
                                    for path in output.splitlines() if path}
                                   | private_changes(repo, doc, args.changed))
            only, full = select(doc, changed_files, args.profile, reworded(repo, args.changed, changed_files)) \
                if changed_files else (set(), None)
            selection = dict(base=args.changed, changed=changed_files[:200], full=full)
            for sid in only or ():
                select_test_modules(doc['suites'][sid], repo, changed_files)
        suites, skipped = plan(doc, args.profile, only, 'not reached by the changes' if args.changed else 'not in --only')
        known = set(profile_suites(doc, args.profile))
        if named - known:
            parser.error(f'--only names suites not in {args.profile}: {", ".join(sorted(named - known))}')
        if only is None and not suites:
            parser.error(f'profile {args.profile} has no suite that runs on {SYSTEM}')
        head = []
        if selection:
            head = [f'SELECT: full profile, {selection["full"]}' if selection['full'] else
                    f'SELECT: {len(only & known)} of {len(known)} suites for {len(changed_files)} changed files since {args.changed}']
        keep = args.logs is not None
        logs = args.logs.resolve() if keep else Path(tempfile.mkdtemp(prefix='host-gate.'))
        logs.mkdir(parents=True, exist_ok=True)
        # As agentd-python.sh does first; Windows has no bash to run it.
        agentd_python = os.environ.get('AGENTD_PYTHON') or subprocess.run(
            ['bash', str(RUNNER_ROOT / 'tools/platform/agentd-python.sh')], capture_output=True, text=True,
            encoding='utf-8', errors='replace', check=True).stdout.strip()
        ctx = dict(repo=str(repo), logs=str(logs), agentd_python=agentd_python, name=repo.name, fresh='1' if args.no_cache else '')
        tools = toolchain()
        initial_inputs, digests = {}, {}
        keys = cache_keys(doc, suites, repo, ctx, tools, inputs=initial_inputs, index=clean_index(repo), digests=digests)
        folder = cache_dir(repo)
        hits = {} if args.no_cache else cache_hits(suites, keys, folder)
        kept = {} if args.no_cache else {sid: names for sid, names in passed_modules(keys, folder).items() if sid not in hits}
        if hits:
            head.append(f'CACHE: {len(hits)} of {len(suites)} suites reused')
        head += [f'CACHE: {len(names)} modules of {sid} passed before on the same inputs' for sid, names in kept.items()]
        # This machine's load, one minute's average; Windows has none.
        load = lambda: round(os.getloadavg()[0], 1) if hasattr(os, 'getloadavg') else None
        load_start = load()
        started = datetime.datetime.now(datetime.timezone.utc)
        files, f0 = source_fingerprint.compute(repo, digests=digests)
        guard = release.source_state(repo)
        changed = set(git(repo, 'diff', '--name-only', 'HEAD').splitlines()) | set(
            git(repo, 'ls-files', '--others', '--exclude-standard').splitlines())
        setup_s = round(time.monotonic() - clock - queued, 1)
        origin = dict(checkout=str(repo), started_at=utc(started), head=guard['head'], profile=args.profile)
        ended = []

        def stopped_keeping(signum, frame):
            # The runner stops a mac run when somebody uses this Mac: what passed is not run again when it goes on.
            kill_running()
            if source_fingerprint.compute(repo)[1] == f0:
                now = cache_keys(doc, suites, repo, ctx, tools, index=clean_index(repo))
                store_results(ended, keys, folder, origin, {sid for sid, key in keys.items() if now.get(sid) == key})
            os._exit(128 + signum)
        on_stop(stopped_keeping)
        found, unmet = run_suites(suites, ctx, hits, ended.append, kept)
        on_stop(stopped)
        ended = time.monotonic()
        results = [found[suite['id']] for suite in suites if suite['id'] in found]
        skipped += [dict(id=sid, reason=f'after failed {need}') for sid, need in unmet.items()]
        passed = all(result.status == 'PASS' for result in results)
        lines = head + [line for result in results for line in result.lines]
        digests = {}
        final_files, f1 = source_fingerprint.compute(repo, digests=digests)
        final_inputs = {}
        final_keys = cache_keys(doc, suites, repo, ctx, tools, inputs=final_inputs, index=clean_index(repo),
                                digests=digests) if f1 == f0 else None
        same = f1 == f0 and final_keys == keys
        if not same:
            lines.append('SOURCES-CHANGED FAIL')
            if final_keys is None:
                scope, snapshots = 'shipping', [(files, final_files)]
            else:
                scope = 'test'
                snapshots = [(before, final_inputs[name]) for name, before in initial_inputs.items()]
            absent = object()
            paths = sorted({path for before, after in snapshots for path in before.keys() | after.keys()
                            if before.get(path, absent) != after.get(path, absent)})
            lines.append(f'SOURCES-CHANGED {scope} paths ({len(paths)}): {json.dumps(paths[:DRIFT_LIMIT])}')
            if final_keys is None:
                lines.append('SOURCES-CHANGED test paths: not compared (shipping inputs changed)')
            else:
                affected = sorted(sid for sid in keys.keys() | final_keys.keys() if keys.get(sid) != final_keys.get(sid))
                lines.append(f'SOURCES-CHANGED affected suites ({len(affected)}): {json.dumps(affected[:DRIFT_LIMIT])}')
        store_results(results, keys, folder, origin,
                      {sid for sid, key in keys.items() if final_keys and final_keys.get(sid) == key})
        passed = passed and same
        finished = datetime.datetime.now(datetime.timezone.utc)
        receipt = gate_receipt.build(
            profile=args.profile, result='PASS' if passed else 'FAIL', partial=only is not None,
            started_at=utc(started), finished_at=utc(finished), duration_s=round((finished - started).total_seconds(), 1),
            checkout=str(repo), head=guard['head'], main=guard['main'], branch=git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'),
            source=dict(algorithm='endfield-release-source/v1', fingerprint=f0, files=len(files), changed_during_run=f1 != f0),
            shipping_sources_clean=guard['shipping_sources_clean'], dirty_shipping=guard['dirty_shipping'],
            dirty_other=sorted(changed - set(guard['dirty_shipping']))[:50],
            suites_sha256=sha256(*suites_files()),
            runner_sha256=gate_receipt.runner_digest(RUNNER_ROOT, repo),
            host=dict(tools, macos=platform.mac_ver()[0]),
            logs_kept=keep or not passed, suites=[dataclasses.asdict(dataclasses.replace(r, modules=None)) for r in results],
            skipped_suites=skipped, selection=selection,
            cache=dict(enabled=not args.no_cache, reused=[r.id for r in results if r.cached]),
            timing=dict(queue_s=round(queued, 1), setup_s=setup_s, teardown_s=round(time.monotonic() - ended, 1),
                        load_start=load_start, load_end=load()))
        stored = gate_receipt.write(receipt, logs if keep else None, gate_receipt.store_dir(repo))
        if not keep and passed:
            shutil.rmtree(logs)
        for line in lines:
            print(line)
        if not keep and not passed:
            print(f'logs: {logs}')  # a red run keeps its suite logs, so the failing tests can be read
        print(f'receipt: {logs / gate_receipt.LATEST if keep else stored}')
        print('GATE PASS' if passed else 'GATE FAIL')
        return 0 if passed else 1


if __name__ == '__main__':
    sys.exit(main())

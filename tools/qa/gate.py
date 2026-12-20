#!/usr/bin/env python3
"""Runs one profile of tools/qa/suites.json and writes a gate receipt (tools/release/gate_receipt.py).
A profile with "from" takes the phases of that profile, each suite named in its "swap" replaced by the one it maps to.
When private/suites.json exists, its suites join the gate and the lanes of its i-th phase run beside those of the i-th
phase of the same-named profile; when either holds a lock block or one of its suites requires a suite of that profile,
its phases follow instead (a profile only it names is its own).

Usage: gate.py --profile <name> [--checkout <dir>] [--logs <dir>] [--only a,b | --changed <base>] [--no-cache]
--only also runs the suites those require. --changed runs only the suites whose paths hold a file changed since <base> (committed, staged, unstaged or untracked,
or under a suite path git ignores and modified after <base>'s commit time), plus the suites they require; a changed
file that no suite and no_suite lists runs the full profile, and so does no changed file unless the profile sets
"empty_changes": "none". A suite's exclude paths are outside both its selection and its cache key.
In dev, a change confined to a suite's test modules can run just those modules and their test consumers.
A profile must run each suite a suite requires before it, earlier in its lane or in an earlier phase. An item of a lane
starts once the item before it in its lane and the suites it requires are done, and of the earlier phases the suites
fatal to the gate, those that take a lock it takes and those whose cwd is under its paths; at most as many items run at
once as the widest phase has lanes. A suite whose requirement failed is skipped. Prints each suite's result lines in
profile order, then
`receipt: <path>` and GATE PASS or GATE FAIL; exits 1 on failure. Without --logs the logs are deleted after the run.
A suite with paths, outside a lock block and not fatal reuses a stored PASS of the same inputs (see cache_keys) unless
another suite that runs requires it; --no-cache reads no stored result. A run stores the PASS of each such suite it ran
whose key did not change during the run (none when the shipping sources changed) under
<main checkout>/.local/cache/gate-results/, shared by all worktrees; a run SIGTERM stops stores those of the suites
that ended before it, by the same rule.
A suite's "os" lists the systems it runs on (default macos); elsewhere it is skipped. A suite with "host": "win" runs on
the Windows build host: outside Windows, gate.py runs it through HOST_RUNNER test (private; absent in a public checkout),
which runs it there in the win-ci profile; only win-* profiles may hold such a suite, and gate.py reuses no stored
result of it (HOST_RUNNER test does, see cache_keys' host).
A suite that runs longer than SUITE_TIMEOUT seconds (each module of a suite with modules) is killed with its process
group and fails. A suite with modules starts them longest first by the seconds of its last run (see module_seconds).
SIGTERM kills the process groups of the suites running and exits 143.
Outside Windows a run holds the `gate` lock of tools/platform/fifo_lock.py in the main checkout, which admits runs by
the machine's load (a win-* profile one of the two `win-gate` slots: its suites run on the Windows host), and a suite
whose cwd is in the directory of private/suites.json (one directory for every worktree) or that needs a window or the gpu runs in its one-slot
`private-build` lock. Window or GPU tests declaring build_inputs take this lock only to copy the listed build products.
Locks are taken in the order gate, gpu, private-build. A suite holding private-build takes no gpu lock.
"""
import argparse
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
import contextlib
import dataclasses
import datetime
import fnmatch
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

SCHEMA = 'endfield-gate-suites/v1'
SUITES_FILE = HERE / 'suites.json'
PRIVATE_SUITES_FILE = RUNNER_ROOT / 'private/suites.json'
HOST_RUNNER = 'private/remote/winhost.py'
NZ = 'FAIL: suite above exited non-zero'
VERDICT = re.compile(r'FAIL|[1-9][0-9]* (failure|failed)')
LOCKED_NEEDS = {'window', 'gpu'}
PRIVATE_BUILD = 'private-build'
# The directory of PRIVATE_SUITES_FILE as a cwd prefix.
PRIVATE_CWD = PRIVATE_SUITES_FILE.parent.name + '/'
SYSTEMS = {'macos', 'windows'}
SYSTEM = 'windows' if os.name == 'nt' else 'macos'
# Companion's own agentd port; no gate suite may use it.
FORBIDDEN_PORT = '48800'
# A stored suite result older than this many days is deleted when its suite stores a new one.
CACHE_DAYS = 14
# Maximum path or suite names printed per input drift line.
DRIFT_LIMIT = 20
# Build output under a path git ignores (private/renderer/core/build): keying on it would change the key on every build.
UNHASHED_DIRS = {*source_fingerprint.EXCLUDED_PARTS, 'build', 'obj', '.venv'}
# Suites that read the character library the checkout's release profile names; their keys cover its current.json.
LIBRARY_SUITES = {'agentd-smoke', 'charbuild-sources', 'charbuild-chain', 'player-core', 'metal-native-pack', 'metal-host',
                  'renderer-private', 'generated-motion-library'}
# Seconds a suite (each module of a suite with modules) may run.
SUITE_TIMEOUT = 1800
# A module of a modules suite is stopped at 10 times its last run, at least MODULE_FLOOR s, at most SUITE_TIMEOUT.
MODULE_FLOOR = 120
# Module processes a suite with modules runs at once, unless it sets "jobs".
JOBS = 6
# Failing cases a parser prints ahead of its count line.
CASE_LINES = 8
# Pids of the suite processes running now; the module processes of a suite run several at once.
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
    lock: object = None
    log: object = None
    cached: object = None
    build_wait_s: float = 0.0


# Parsers: (suite, output, exit code, module results or None) -> dict(lines, tests, failures, skipped, ok, nz).
# ok False fails the suite; nz True prints NZ as a non-zero exit would.

def _numbers(pattern, text):
    return [int(m.group(1)) for m in re.finditer(pattern, text)]


def parse_exit(suite, output, code, modules):
    line = suite.get('line') or {}
    text = line.get('pass' if code == 0 else 'fail')
    parsed = dict(lines=[text] if text else [])
    if suite.get('id') == 'browser-unit' and (counts := _numbers(r'(?m)^(?:#|ℹ) tests (\d+)', output)):
        parsed.update(tests=sum(counts), skipped=sum(_numbers(r'(?m)^(?:#|ℹ) skipped (\d+)', output)))
    return parsed


def parse_build(suite, output, code, modules):
    parsed = parse_exit(suite, output, code, modules)
    if code != 0:
        parsed['lines'] = output.splitlines()[-20:] + parsed['lines']
    return parsed


def parse_tail1(suite, output, code, modules):
    lines = output.splitlines()[-1:]
    if lines and (swift := re.search(r'^HELPER-MAC: .*swift test (\d+) tests,', lines[0])):
        return dict(lines=lines, tests=int(swift[1]))
    if lines and (counts := re.fullmatch(r'ELECTRON-[\w-]+ (\d+) passed (\d+) failed (\d+) skipped', lines[0])):
        passed, failed, skipped = map(int, counts.groups())
        return dict(lines=lines, tests=passed + failed + skipped, failures=failed, skipped=skipped,
                    ok=passed > 0 and not failed)
    return dict(lines=lines)


def parse_last_passfail(suite, output, code, modules):
    found = [line for line in output.splitlines() if re.search('PASS|FAIL', line)]
    return dict(lines=found[-1:], ok=bool(found), nz=not found)


def parse_xctest_sum(suite, output, code, modules):
    """Per-bundle Executed totals summed, after the first CASE_LINES failing cases."""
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
    """The summary over one unittest process per module."""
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
    """The last '<label>: <n> checks, <m> failed' line after the first CASE_LINES 'FAIL ' lines; without it, the
    output's tail (a failed build)."""
    label, lines = suite['label'], output.splitlines()
    found = [line for line in lines if re.fullmatch(rf'{re.escape(label)}: [0-9]+ checks, [0-9]+ failed', line)][-1:]
    if not found:
        return dict(lines=lines[-20:] + [f'{label}: FAIL no checks ran'], ok=False)
    checks, failed = map(int, re.findall(r'[0-9]+', found[0][len(label):]))
    cases = [line for line in lines if line.startswith('FAIL ')][:CASE_LINES]
    return dict(lines=cases + found, tests=checks, failures=failed, ok=checks > 0)


def _count(output, word, pattern):
    """The number before <word> on the last line matching pattern, else 0."""
    last = [line for line in output.splitlines() if re.search(pattern, line)][-1:]
    found = re.search(rf'([0-9]+) {word}', last[0]) if last else None
    return int(found.group(1)) if found else 0


def _counted(suite, output, pattern):
    passed, failed = _count(output, 'passed', pattern), _count(output, 'failed', pattern)
    return dict(lines=[suite['line'].format(passed=passed, failed=failed)], tests=passed, failures=failed)


def parse_vitest_count(suite, output, code, modules):
    return _counted(suite, output, r'^ +Tests +[0-9]')


def parse_playwright_count(suite, output, code, modules):
    passed, failed = _count(output, 'passed', r'^ +[0-9]+ passed'), _count(output, 'failed', r'^ +[0-9]+ failed')
    return dict(lines=[suite['line'].format(passed=passed, failed=failed)], tests=passed, failures=failed)


def parse_host_link(suite, output, code, modules):
    lines = output.splitlines()
    return dict(lines=[line for line in lines if line.startswith('FAIL ')] + lines[-1:])


def parse_remote(suite, output, code, modules):
    """The host's result of the suite, from the JSON last line of HOST_RUNNER test."""
    try:
        done = {s['id']: s for s in json.loads(output.splitlines()[-1])['suites']}[suite['id']]
    except (IndexError, ValueError, KeyError, TypeError):
        return dict(lines=output.splitlines()[-20:] + [f'{suite["id"]}: FAIL no result from the Windows host'], ok=False)
    return dict(lines=done['lines'], tests=done['tests'], failures=done['failures'], skipped=done['skipped'],
                ok=done['status'] == 'PASS')


PARSERS = dict(exit=parse_exit, tail1=parse_tail1, last_passfail=parse_last_passfail,
               xctest_sum=parse_xctest_sum, checks=parse_checks,
               unittest_modules=parse_unittest_modules, vitest_count=parse_vitest_count,
               playwright_count=parse_playwright_count, host_link=parse_host_link, build=parse_build,
               remote=parse_remote)
# Parsers whose suites print NZ after a non-zero exit.
NZ_PARSERS = {'tail1', 'last_passfail', 'xctest_sum', 'host_link'}


def suites_files():
    return [SUITES_FILE] + ([PRIVATE_SUITES_FILE] if PRIVATE_SUITES_FILE.exists() else [])


def load_suites(path=SUITES_FILE, private=PRIVATE_SUITES_FILE):
    doc = json.loads(Path(path).read_text(encoding='utf-8'))
    if doc.get('schema') != SCHEMA:
        raise ValueError(f'{path}: schema is not {SCHEMA}')
    for profile in doc['profiles'].values():
        if 'from' in profile:
            swap = profile.pop('swap', {})
            sub = lambda item: (dict(item, suites=[swap.get(sid, sid) for sid in item['suites']])
                                if isinstance(item, dict) else swap.get(item, item))
            profile['phases'] = [dict(phase, lanes=[[sub(item) for item in lane] for lane in phase['lanes']])
                                 for phase in doc['profiles'][profile.pop('from')]['phases']]
    if Path(private).exists():
        extra = json.loads(Path(private).read_text(encoding='utf-8'))
        if extra.get('schema') != SCHEMA:
            raise ValueError(f'{private}: schema is not {SCHEMA}')
        for sid, suite in extra['suites'].items():
            if sid in doc['suites']:
                raise ValueError(f'{private}: suite {sid} is already in {path}')
            doc['suites'][sid] = suite
        for name, profile in extra['profiles'].items():
            phases = doc['profiles'].setdefault(name, {**profile, 'phases': []})['phases']
            public = [item for phase in phases for lane in phase['lanes'] for item in lane]
            own = [item for phase in profile['phases'] for lane in phase['lanes'] for item in lane]
            # Lock blocks keep their order, and a private suite that requires a public one runs after it.
            if any(isinstance(item, dict) for item in public + own) or \
                    set(public) & {need for sid in own for need in doc['suites'][sid].get('requires', [])}:
                phases += profile['phases']
                continue
            for i, phase in enumerate(profile['phases']):
                if i < len(phases):
                    phases[i] = dict(phases[i], lanes=phases[i]['lanes'] + phase['lanes'])
                else:
                    phases.append(phase)
    if FORBIDDEN_PORT in json.dumps(doc):
        raise ValueError(f'{path}: port {FORBIDDEN_PORT} is Companion\'s; gate suites may not use it')
    for sid, suite in doc['suites'].items():
        suite['id'] = sid
        if suite.get('parse') not in PARSERS:
            raise ValueError(f'{sid}: unknown parse {suite.get("parse")!r}')
        if not set(suite.get('needs', [])) <= LOCKED_NEEDS:
            raise ValueError(f'{sid}: unknown needs {suite["needs"]}')
        if files := suite.get('build_inputs'):
            if not suite.get('needs') or suite.get('cwd') or suite.get('modules'):
                raise ValueError(f'{sid}: build_inputs requires a window or GPU command run from the checkout root')
            if any(not path.startswith((PRIVATE_CWD, '.local/cache/')) or '..' in Path(path).parts for path in files):
                raise ValueError(f'{sid}: build_inputs must be relative paths under {PRIVATE_CWD} or .local/cache/')
        if not set(suite.get('requires', [])) <= set(doc['suites']):
            raise ValueError(f'{sid}: requires unknown suites {suite["requires"]}')
        if not set(suite.get('os', ['macos'])) <= SYSTEMS:
            raise ValueError(f'{sid}: unknown os {suite["os"]}')
        if suite.get('host') not in (None, 'win') or (suite.get('host') and 'windows' not in suite.get('os', [])):
            raise ValueError(f'{sid}: host may only be "win", for a suite whose os holds windows')
    for name, profile in doc['profiles'].items():
        seen = []
        for phase in profile['phases']:
            earlier = set(seen)
            for lane in phase['lanes']:
                done = set(earlier)
                for item in lane:
                    block = item if isinstance(item, dict) else None
                    for sid in block['suites'] if block else [item]:
                        if sid not in doc['suites']:
                            raise ValueError(f'profile {name}: unknown suite {sid}')
                        if doc['suites'][sid].get('host') == 'win' and not name.startswith('win-'):
                            raise ValueError(f'profile {name}: {sid} runs on the Windows host, so only a win-* profile may run it')
                        locked = bool(LOCKED_NEEDS & set(doc['suites'][sid].get('needs', [])))
                        if locked and not (block and block['lock'] == 'gpu'):
                            raise ValueError(f'profile {name}: {sid} needs a window or the gpu, so it must sit in a gpu block')
                        if not locked and block and block['lock'] == 'gpu':
                            raise ValueError(f'profile {name}: {sid} needs no window or gpu, so it takes no gpu lock')
                        if missing := set(doc['suites'][sid].get('requires', [])) - done:
                            raise ValueError(f'profile {name}: {sid} requires {", ".join(sorted(missing))}, which must '
                                             'run before it: earlier in its lane or in an earlier phase')
                        done.add(sid)
                        seen.append(sid)
        if len(seen) != len(set(seen)):
            raise ValueError(f'profile {name}: a suite appears twice')
    return doc


def _under(path, entries):
    """Entries ending in / are directories; the others are files."""
    return any(path == entry or (entry.endswith('/') and path.startswith(entry)) for entry in entries)


def reads(suite, path):
    return _under(path, suite.get('paths', ())) and not any(
        path.startswith(pattern) if pattern.endswith('/') else fnmatch.fnmatchcase(path, pattern)
        for pattern in suite.get('exclude', ()))


IMAGES = ('.png', '.jpg', '.jpeg', '.gif', '.webp')


def select(doc, changed, profile=None):
    """(ids of the suites the changed files reach, with what they require, None) or (None, why the full profile runs).

    Match all known paths, but only add prerequisites for suites in the requested profile."""
    if not changed:
        return None, 'no changed files'
    for path in changed:
        if path in ('tools/qa/suites.json', 'private/suites.json') or _under(path, doc.get('full_on', [])):
            return None, f'{path} changes the gate'
    suites = doc['suites']
    picked = {sid for sid, suite in suites.items() if 'paths' not in suite or '.' in suite['paths']}
    for path in changed:
        hit = {sid for sid, suite in suites.items() if reads(suite, path)}
        # An image outside every suite's paths is a screenshot a session left, not an input.
        if not hit and not _under(path, doc.get('no_suite', [])) and not path.lower().endswith(IMAGES):
            return None, f"{path} is in no suite's paths"
        picked |= hit
    if profile is not None:
        picked &= {sid for phase in doc['profiles'][profile]['phases'] for lane in phase['lanes']
                   for item in lane for sid in (item['suites'] if isinstance(item, dict) else [item])}
    return with_requires(suites, picked), None


def with_requires(suites, picked):
    """`picked` and every suite they require, transitively."""
    picked, todo = set(picked), list(picked)
    while todo:
        for need in suites[todo.pop()].get('requires', []):
            if need not in picked:
                picked.add(need)
                todo.append(need)
    return picked


def private_changes(repo, doc, base):
    """The files under the suite paths whose top directory git ignores, modified after base's commit time;
    UNHASHED_DIRS are skipped as blobs skips them."""
    since = int(git(repo, 'show', '-s', '--format=%ct', base))
    paths = {path for suite in doc['suites'].values() for path in suite.get('paths', [])}
    # check-ignore refuses a path beyond a symbolic link, and a worktree's ignored top directory is one.
    tops = sorted({path.split('/', 1)[0] for path in paths})
    ignored = set(subprocess.run(['git', '-C', str(repo), 'check-ignore', '--no-index', '--stdin'], input='\n'.join(tops),
                                 capture_output=True, text=True, encoding='utf-8', errors='replace').stdout.split())
    entries = sorted(path for path in paths if path.split('/', 1)[0] in ignored)
    found = set()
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
    """A host: win suite outside Windows becomes a run of HOST_RUNNER test on the host."""
    if suite.get('host') != 'win' or os.name == 'nt':
        return suite
    rest = {key: value for key, value in suite.items() if key not in ('modules', 'cwd', 'env', 'nice', 'line')}
    return dict(rest, os=[SYSTEM], run=[sys.executable, '-I', '{repo}/' + HOST_RUNNER, 'test', '--checkout', '{repo}',
                           suite['id']], parse='remote')


def run_command(argv, cwd, env, log, timeout):
    """(exit code, output); a timeout aborts the process group, which lets faulthandler write each thread's stack to
    the log, kills it 5 s later and returns 124."""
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


def stopped(signum, _frame):
    """SIGTERM or SIGHUP: kills the suites running now, each in a session a signal to gate.py's group does not reach."""
    for pid in list(RUNNING):
        with contextlib.suppress(ProcessLookupError, PermissionError):  # Darwin: EPERM for a group of zombies only
            os.killpg(pid, signal.SIGKILL)
    os._exit(128 + signum)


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
    """Narrow a dev run only when every touched input is an unambiguous collected test.

    Tests share fixtures by importing other tests. Include transitive consumers, even those using
    quoted module names. A deleted module, fixture, product edit or shared helper keeps the full suite.
    The narrower patterns are part of the cache key, so a full run can never reuse a partial result.
    """
    if '.' in suite.get('paths', ()) or suite.get('host'):
        return
    touched = {p for p in changed if reads(suite, p)}
    if not touched:
        return
    if globs := suite.get('test_files'):
        # These runners accept paths relative to cwd. Keep the whole suite on shared inputs, deletions,
        # conditional skips or test files imported by other tests.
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


def builds_privately(suite):
    return suite.get('cwd', '').startswith(PRIVATE_CWD) or bool(LOCKED_NEEDS & set(suite.get('needs', [])))


@contextlib.contextmanager
def private_build(suite, ctx):
    """Holds private-build for a suite whose cwd is under PRIVATE_CWD or that needs a window or the gpu."""
    if os.name == 'nt' or not builds_privately(suite):
        yield 0.0
        return
    repo = Path(ctx['repo'])
    with fifo_lock.held(PRIVATE_BUILD, f'gate {suite["id"]} {repo}', cache_dir(repo).parent) as waited:
        yield round(waited, 1)


def run_suite(suite, ctx):
    # A read-only device probe takes a build root as its last argument. Other worktrees can
    # rebuild while the probe exercises the copied host. Its GPU lock still covers the entire run.
    if not (inputs := suite.get('build_inputs')):
        with private_build(suite, ctx) as waited:
            result = run_one(suite, ctx)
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
        return dataclasses.replace(run_one(probe, ctx), build_wait_s=waited)


def c_headers(package):
    """The C headers that the module.modulemap files of a SwiftPM package and of its local dependencies name, with the
    headers they include by quoted name."""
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
    """Empties a swift suite's --scratch-path when the C headers its modules name changed since it was built: SwiftPM
    does not recompile Swift against them, and stale objects read old struct layouts."""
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


def run_one(suite, ctx):
    start = time.time()
    logs = Path(ctx['logs'])
    env = dict(suite_environ(), AGENTD_PYTHON=ctx['agentd_python'])
    env.update({key: fill(value, ctx) for key, value in suite.get('env', {}).items()})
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
        order = sorted(names, key=lambda entry: -last.get(entry[0], float('inf')))
        with ThreadPoolExecutor(suite.get('jobs', JOBS)) as pool:
            ran = {name: rest for name, *rest in pool.map(one, order)}
        modules = [(name, *ran[name][:2]) for name, _, _ in names]
        stored.parent.mkdir(parents=True, exist_ok=True)
        partial = stored.with_suffix(f'.{os.getpid()}.tmp')
        durations = {name: ran[name][2] for name, _, _ in names}
        if suite.get('partial_modules'):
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
    result.seconds, result.log = round(time.time() - start, 1), log
    return result


def evaluate(suite, output, code, modules=None):
    parsed = PARSERS[suite['parse']](suite, output, code, modules)
    lines = list(parsed['lines'])
    tests, skipped = parsed.get('tests'), parsed.get('skipped')
    if skipped is not None and skipped > suite.get('max_skipped', skipped):
        lines[-1] += f', {skipped} skipped > max {suite["max_skipped"]}'
    passed = lambda: (code == 0 and parsed.get('ok', True) and not any(VERDICT.search(line) for line in lines)
                      and (tests or 0) >= suite.get('min_tests', 0)
                      and (skipped or 0) <= suite.get('max_skipped', skipped or 0))
    if suite['parse'] in NZ_PARSERS and (code != 0 or parsed.get('nz')):
        lines.append(NZ)
    return SuiteResult(suite['id'], lines, 'PASS' if passed() else 'FAIL', code, tests, parsed.get('failures'), skipped)


def run_block(block, suites, ctx):
    """Runs the suites of a lock block one after another while holding its fifo_lock lock, as gpu-lock.sh holds it."""
    with fifo_lock.held(block['lock'], fill(block['label'], ctx), cache_dir(Path(ctx['repo'])).parent):
        return [dataclasses.replace(run_suite(suite, ctx), lock=block['lock']) for suite in suites]


def plan(doc, profile_name, only, only_reason='not in --only'):
    """The profile's phases of lanes of items: ('suite', suite), ('block', block, [suite]) or ('skip', suite, reason, [id])."""
    resolve = lambda sid: delegated(doc['suites'][sid])

    def item(suite):
        if only is not None and suite['id'] not in only:
            return ('skip', suite, only_reason, [suite['id']])
        if SYSTEM not in suite.get('os', ['macos']):
            return ('skip', suite, f'not on {SYSTEM}', [suite['id']])
        return ('suite', suite)

    phases = []
    for phase in doc['profiles'][profile_name]['phases']:
        lanes = []
        for lane in phase['lanes']:
            items = []
            for entry in lane:
                if isinstance(entry, dict):
                    inner = [item(resolve(sid)) for sid in entry['suites']]
                    run = [i[1] for i in inner if i[0] == 'suite']
                    items += [('block', entry, run)] if run else []
                    items += [i for i in inner if i[0] == 'skip']
                else:
                    items.append(item(resolve(entry)))
            lanes.append(items)
        phases.append(lanes)
    return phases


def follows(earlier, later):
    """Whether the item `later` of a later phase waits for `earlier` though it requires none of its suites: `earlier`
    holds a suite fatal to the gate, takes a lock `later` takes, or runs a suite in a cwd (where it builds) that is under
    the paths of `later`."""
    paths = [path for suite in later['suites'] for path in suite.get('paths', [])]
    return (any(suite.get('fatal') == 'gate' for suite in earlier['suites']) or bool(earlier['locks'] & later['locks'])
            or any(suite.get('cwd') and ('.' in paths or _under(suite['cwd'].rstrip('/') + '/', paths))
                   for suite in earlier['suites']))


def schedule(phases):
    """The items of phases in profile order, each a dict with its phase, lane, entry, suites, locks and the indices of the
    items it waits for: those before it in its lane, those with a suite it requires and the earlier ones it follows."""
    nodes = []
    for p, lanes in enumerate(phases):
        for lane, items in enumerate(lanes):
            for entry in items:
                suites = [] if entry[0] == 'skip' else [entry[1]] if entry[0] == 'suite' else entry[2]
                locks = ({entry[1]['lock']} if entry[0] == 'block' else set()) | \
                    ({PRIVATE_BUILD} if any(builds_privately(suite) for suite in suites) else set())
                nodes.append(dict(phase=p, lane=(p, lane), entry=entry, suites=suites, locks=locks))
    owner = {suite['id']: n for n, node in enumerate(nodes) for suite in node['suites']}
    for n, node in enumerate(nodes):
        node['waits'] = {m for m in range(n) if nodes[m]['lane'] == node['lane']}
        node['waits'] |= {owner[need] for suite in node['suites'] for need in suite.get('requires', [])
                          if need in owner and owner[need] != n}
        node['waits'] |= {m for m in range(n) if nodes[m]['phase'] < node['phase'] and follows(nodes[m], node)}
    return nodes


def run_profile(phases, ctx, hits=None, finished=None):
    """(lines, results, skipped suites, passed, seconds per phase). hits: {suite id: SuiteResult} reused in place of
    running the suite; finished: called with the results of each item as it ends.

    An item starts once the items it waits for (see schedule) are done and fewer items run than the widest phase has
    lanes, earlier items first. A failed fatal suite skips the rest of its lane, a failed suite fatal to the gate every
    later phase, and a suite whose requirement failed or was skipped so is skipped."""
    hits, nodes = hits or {}, schedule(phases)
    width = max([1, *map(len, phases)])
    done, running, spans, failed, stopped, abort = {}, {}, {}, set(), {}, None

    def run(entry):
        return [run_suite(entry[1], ctx)] if entry[0] == 'suite' else run_block(entry[1], entry[2], ctx)
    with ThreadPoolExecutor(width) as pool:
        while len(done) < len(nodes):
            for n, node in enumerate(nodes):
                if n in done or n in running.values() or not node['waits'] <= done.keys():
                    continue
                entry, names = node['entry'], [suite['id'] for suite in node['suites']]
                fatal = f'after fatal {abort[0].id}' if abort and abort[1] < node['phase'] else None
                if not fatal and entry[0] != 'skip' and node['lane'] in stopped:
                    fatal = f'after fatal {stopped[node["lane"]]}'
                if fatal:
                    names = names or entry[3]
                    done[n] = [(('skip', entry[1] if entry[0] == 'suite' else None, fatal, names), [])]
                    failed.update(names)
                    continue
                if entry[0] == 'skip':
                    done[n] = [(entry, [])]
                    continue
                unmet = {suite['id']: bad[0] for suite in node['suites']
                         if (bad := [need for need in suite.get('requires', []) if need in failed])}
                skips = [(('skip', suite, f'after failed {unmet[suite["id"]]}', [suite['id']]), [])
                         for suite in node['suites'] if suite['id'] in unmet]
                left = [suite for suite in node['suites'] if suite['id'] not in unmet]
                if not left:
                    done[n] = skips
                    failed.update(unmet)
                elif entry[0] == 'suite' and entry[1]['id'] in hits:
                    done[n] = [(entry, [hits[entry[1]['id']]])]
                elif len(running) < width:
                    failed.update(unmet)
                    node['skips'], node['began'] = skips, time.monotonic()
                    node['ran'] = entry if entry[0] == 'suite' else ('block', entry[1], left)
                    running[pool.submit(run, node['ran'])] = n
            if running:
                for future in wait(running, return_when=FIRST_COMPLETED)[0]:
                    n = running.pop(future)
                    node, results = nodes[n], future.result()
                    spans[n] = (node['began'], time.monotonic())
                    done[n] = node['skips'] + [(node['ran'], results)]
                    if finished:
                        finished(results)
                    failed.update(result.id for result in results if result.status == 'FAIL')
                    entry = node['entry']
                    if entry[0] == 'suite' and results[0].status == 'FAIL' and entry[1].get('fatal'):
                        stopped[node['lane']] = entry[1]['id']
                        if entry[1]['fatal'] == 'gate':
                            abort = abort or (results[0], node['phase'])
    outcome = [pair for n in range(len(nodes)) for pair in done[n]]
    abort = abort and abort[0]
    phase_seconds = []
    for p in range(len(phases)):
        ran = [spans[n] for n in spans if nodes[n]['phase'] == p]
        phase_seconds.append(round(max(end for _, end in ran) - min(start for start, _ in ran), 1) if ran else 0.0)
    lines, results, skipped = [], [], []
    for entry, done in outcome:
        if entry[0] == 'skip':
            skipped += [dict(id=sid, reason=entry[2]) for sid in entry[3]]
        results += done
        lines += [line for result in done for line in result.lines]
    if abort:
        lines = list(abort.lines)
    return lines, results, skipped, verdict(results), phase_seconds


def verdict(results):
    return all(result.status == 'PASS' for result in results)


def git(root, *args):
    return subprocess.run(['git', '-C', str(root), *args], capture_output=True, text=True,
                          encoding='utf-8', errors='replace').stdout.strip()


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


def cache_dir(repo):
    """<main checkout>/.local/cache/gate-results: the main checkout and its worktrees share one cache."""
    common = git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')
    return (Path(common).parent if common else Path(repo)) / '.local/cache/gate-results'


def module_seconds(repo, sid):
    """<main checkout>/.local/cache/gate-module-seconds/<sid>.json: {module log name: seconds} of the suite's last run."""
    return cache_dir(repo).parent / 'gate-module-seconds' / f'{sid}.json'


@contextlib.contextmanager
def checkout_lock(repo, profile):
    """Holds repo's own one-slot lock, then the gate (or a win-gate slot) of fifo_lock in repo's main checkout, and prints
    GATE QUEUE once when it has to wait. Yields the seconds it queued."""
    if os.name == 'nt':
        # fifo_lock.alive's os.kill(pid, 0) would terminate the holder there.
        yield 0.0
        return
    directory = cache_dir(repo).parent
    root = directory.parents[1]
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
    slots = 'win-gate' if profile.startswith('win-') else 'gate'
    with fifo_lock.held(own, label, directory, tell(own)) as mine, \
            fifo_lock.held(slots, label, directory, tell(slots)) as queued:
        yield mine + queued


def blobs(repo, entries, known=None, digests=None):
    """{path: id} of the existing tracked and untracked, not ignored, files under entries: their git blob id, known's
    for the paths in it (see blob_ids).

    An entry git lists nothing under (a directory git ignores) gives the sha256 of each file under it outside
    UNHASHED_DIRS instead, through digests (see source_fingerprint.remembered)."""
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
    """{path: git blob id} of the files paths: known's ({path: id}), and for the others what git hash-object reads."""
    rest = [path for path in paths if path not in known]
    read = subprocess.run(['git', '-C', str(repo), 'hash-object', '--stdin-paths'], input=''.join(p + '\n' for p in rest),
                          capture_output=True, text=True, encoding='utf-8', errors='replace',
                          check=True).stdout.split() if rest else []
    return {**{path: known[path] for path in paths if path in known}, **dict(zip(rest, read))}


def clean_index(repo):
    """{path: blob id} of the tracked regular files from the index when git status lists nothing, so that no file need
    be read for its id; else None."""
    if subprocess.run(['git', '--no-optional-locks', '-C', str(repo), 'status', '--porcelain', '-z',
                       '--untracked-files=all'], capture_output=True, check=True).stdout:
        return None
    staged = subprocess.run(['git', '-C', str(repo), 'ls-files', '-s', '-z'], capture_output=True,
                            check=True).stdout.decode()
    # Mode, id, stage, then the path after a tab; a symbolic link's id is not that of the file it names.
    return {path: meta.split()[1] for meta, path in (line.split('\t', 1) for line in staged.split('\0') if line)
            if meta.startswith(('100644 ', '100755 '))}


def library_digest(repo):
    """Cache inputs only. Some suites always use the local library, even when another uses an override."""
    local = Path(repo, 'private/release/release.json')
    profile = local if local.is_file() else Path(repo, 'app/packaging/release.json')
    default = '.local/library/current.json'
    paths = [repo / default, (repo / 'private').resolve().parent / default]
    try:
        catalog = json.loads(profile.read_text(encoding='utf-8')).get('character_catalog')
        if isinstance(catalog, str):
            paths.append(repo / catalog)
    except (OSError, ValueError):
        pass
    for var in ('AAC_CHARACTER_CATALOG', 'AAC_CARDTABLE_LIBRARY', 'AAC_TABLE_LIBRARY'):
        if override := os.environ.get(var):
            cwd = 'renderer/host' if var == 'AAC_TABLE_LIBRARY' else 'charbuild/tests'
            paths.append(repo / 'private' / cwd / override)
    digests = []
    for path in paths:
        try:
            digests.append(sha256(path))
        except OSError:
            digests.append('absent')
    return digests


def table_inputs(repo, sid):
    """A cached skip expires when the optional table package is installed or replaced."""
    if sid == 'metal-host':
        override, cwd = 'AAC_TABLE_PROPS', 'renderer/host'
    elif sid == 'charbuild-chain':
        override, cwd = 'AAC_PROPS_PACKAGE', 'charbuild/tests'
    else:
        return None
    if custom := os.environ.get(override):
        paths = [repo / 'private' / cwd / custom]
    else:
        paths = [root / '.local/props/cardtable.acchar' for root in (repo, (repo / 'private').resolve().parent)]
    return [path.stat().st_mtime_ns if path.is_file() else None for path in paths]


def private_test_files(repo):
    """Test discovery also runs on local copies without a private git index."""
    root = repo / 'private'
    if not (root / 'suites.json').is_file():
        return
    for directory, dirs, names in os.walk(root):
        dirs[:] = [name for name in dirs if name != '.git' and name not in UNHASHED_DIRS]
        for name in fnmatch.filter(names, 'test_*.py'):
            path = Path(directory, name)
            if path.is_file():
                yield path.relative_to(repo).as_posix()


def cache_keys(doc, phases, repo, ctx, tools, *, inputs=None, index=None, digests=None, host=False):
    """{suite id: key} of the suites to run whose PASS may be reused: with paths, outside lock blocks, not fatal and,
    unless host, not run on the Windows host.

    A key covers the resolved suite, the gate's own files, the toolchain, the AAC_* and AGENTD_PYTHON
    environment (not with host: the host's run sees none of it), the files under the suite's paths and the key of each
    suite it requires, transitively; a suite in LIBRARY_SUITES also covers library_digest. When given, inputs keeps the
    path maps that were read for diagnosis, index (see clean_index) gives the blob ids of the files in it, and digests
    (see source_fingerprint.remembered) keeps the files read for their sha256."""
    suites = [e[1] for lanes in phases for items in lanes for e in items
              if e[0] == 'suite' and e[1].get('paths') and not e[1].get('fatal') and (host or not e[1].get('host'))]
    if not suites:
        return {}
    resolved = {s['id']: s for lanes in phases for items in lanes for e in items
                for s in (e[2] if e[0] == 'block' else [e[1]])}
    needed, todo = {}, list(suites)
    while todo:
        suite = todo.pop()
        if suite['id'] not in needed:
            needed[suite['id']] = suite
            todo += [resolved.get(sid, doc['suites'][sid]) for sid in suite.get('requires', [])]
    # Whole-tree checks see new files before they are committed. Private suite coverage needs only
    # the file names and path presence. The suites that execute those files key on their contents.
    known, tracked = dict(index or {}), {}
    if any('.' in suite.get('paths', []) for suite in needed.values()):
        listing = subprocess.check_output(['git', '-C', str(repo), 'ls-files', '-z', '-c', '-o', '--exclude-standard'])
        names = [name for name in listing.decode().split('\0') if name]
        known.update(blob_ids(repo, [name for name in names if Path(repo, name).is_file()], known))
        tracked = {name: known.get(name) for name in names}
        if (repo / 'private/suites.json').is_file():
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
    library = library_digest(repo) if LIBRARY_SUITES & needed.keys() else None
    own = {sid: hashlib.sha256(json.dumps(dict(
                common, suite=suite, tracked=tracked if '.' in suite.get('paths', []) else None, table=table_inputs(repo, sid),
                files=[[p, b] for p, b in files.items() if reads(suite, p)],
                **({'library': library} if sid in LIBRARY_SUITES else {})),
                sort_keys=True).encode()).hexdigest()
           for sid, suite in needed.items()}

    def key(sid):
        return hashlib.sha256(json.dumps([own[sid], [key(need) for need in sorted(needed[sid].get('requires', []))]])
                              .encode()).hexdigest()
    return {suite['id']: key(suite['id']) for suite in suites}


def cache_hits(phases, keys, folder):
    """{suite id: SuiteResult} of the stored results to reuse; a suite that another suite to run requires runs too."""
    def stored_at(path):
        # Another run's store_results may delete it at any moment.
        try:
            return json.loads(path.read_text(encoding='utf-8'))
        except FileNotFoundError:
            return None
    stored = {sid: entry for sid, key in keys.items() if (entry := stored_at(folder / sid / f'{key}.json')) is not None}
    planned = [s for lanes in phases for items in lanes for e in items if e[0] != 'skip'
               for s in ([e[1]] if e[0] == 'suite' else e[2])]
    while needed := {need for s in planned if s['id'] not in stored for need in s.get('requires', [])} & set(stored):
        for sid in needed:
            del stored[sid]
    return {sid: SuiteResult(sid, entry['lines'], 'PASS', 0, entry['tests'], entry['failures'], entry['skipped'],
                             cached=dict(key=keys[sid], from_checkout=entry['checkout'],
                                         from_started_at=entry['started_at'], seconds=entry['seconds']))
            for sid, entry in stored.items()}


def store_results(results, keys, folder, origin, store):
    """Deletes the stored PASS of each suite that failed under its key; stores each PASS that ran of the suites in store.

    origin: the checkout, started_at, head and profile of this run."""
    for result in results:
        if result.status != 'PASS' and result.id in keys:
            (folder / result.id / f'{keys[result.id]}.json').unlink(missing_ok=True)
        if result.id in store and result.status == 'PASS' and result.id in keys and not result.cached:
            path = folder / result.id / f'{keys[result.id]}.json'
            path.parent.mkdir(parents=True, exist_ok=True)
            # Other worktrees read the same folder; a reader sees the old file or the whole new one.
            partial = path.with_suffix(f'.{os.getpid()}.tmp')
            partial.write_text(json.dumps(dict(dataclasses.asdict(result), **origin), indent=1) + '\n', encoding='utf-8')
            os.replace(partial, path)
            for old in path.parent.glob('*.json'):
                # Another run may have removed it since the glob.
                with contextlib.suppress(FileNotFoundError):
                    if time.time() - old.stat().st_mtime > CACHE_DAYS * 86400:
                        old.unlink()


def main(argv=None):
    clock = time.monotonic()
    signal.signal(signal.SIGTERM, stopped)
    if hasattr(signal, 'SIGHUP'):
        signal.signal(signal.SIGHUP, stopped)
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
        if args.profile not in doc['profiles']:
            parser.error(f'--profile must be one of {", ".join(doc["profiles"])}')
        named = set(args.only.split(',')) if args.only else set()
        only = with_requires(doc['suites'], named & set(doc['suites'])) | named if args.only else None
        selection = None
        if args.changed:
            if subprocess.run(['git', '-C', str(repo), 'rev-parse', '--verify', '-q', f'{args.changed}^{{commit}}'],
                              capture_output=True).returncode:
                parser.error(f'--changed: {args.changed} is not a commit in {repo}')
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
            only, full = select(doc, changed_files, args.profile)
            if not changed_files and doc['profiles'][args.profile].get('empty_changes') == 'none':
                only, full = set(), None
            selection = dict(base=args.changed, changed=changed_files[:200], full=full)
            if args.profile == 'dev' and only:
                for sid in only:
                    select_test_modules(doc['suites'][sid], repo, changed_files)
        phases = plan(doc, args.profile, only, 'not reached by the changes' if args.changed else 'not in --only')
        known = {e[1]['id'] for lanes in phases for items in lanes for e in items if e[0] != 'block'}
        known |= {s['id'] for lanes in phases for items in lanes for e in items if e[0] == 'block' for s in e[2]}
        if named - known:
            parser.error(f'--only names suites not in {args.profile}: {", ".join(sorted(named - known))}')
        if only is None and not any(e[0] != 'skip' for lanes in phases for items in lanes for e in items):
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
        ctx = dict(repo=str(repo), logs=str(logs), agentd_python=agentd_python, name=repo.name)
        tools = toolchain()
        initial_inputs, digests = {}, {}
        keys = cache_keys(doc, phases, repo, ctx, tools, inputs=initial_inputs, index=clean_index(repo), digests=digests)
        folder = cache_dir(repo)
        hits = {} if args.no_cache else cache_hits(phases, keys, folder)
        if hits:
            planned = [s for lanes in phases for items in lanes for e in items if e[0] != 'skip'
                       for s in ([e[1]] if e[0] == 'suite' else e[2])]
            head.append(f'CACHE: {len(hits)} of {len(planned)} suites reused')
        started = datetime.datetime.now(datetime.timezone.utc)
        files, f0 = source_fingerprint.compute(repo, digests=digests)
        guard = release.source_state(repo)
        changed = set(git(repo, 'diff', '--name-only', 'HEAD').splitlines()) | set(
            git(repo, 'ls-files', '--others', '--exclude-standard').splitlines())
        setup_s = round(time.monotonic() - clock - queued, 1)
        origin = dict(checkout=str(repo), started_at=utc(started), head=guard['head'], profile=args.profile)
        ended = []

        def stopped_keeping(signum, frame):
            # A mac run gives its slot away so: what passed before is not run again when it holds one again.
            for pid in list(RUNNING):
                with contextlib.suppress(ProcessLookupError, PermissionError):  # Darwin: EPERM for zombies only
                    os.killpg(pid, signal.SIGKILL)
            if source_fingerprint.compute(repo)[1] == f0:
                now = cache_keys(doc, phases, repo, ctx, tools, index=clean_index(repo))
                store_results(ended, keys, folder, origin, {sid for sid, key in keys.items() if now.get(sid) == key})
            os._exit(128 + signum)
        signal.signal(signal.SIGTERM, stopped_keeping)
        if hasattr(signal, 'SIGHUP'):
            signal.signal(signal.SIGHUP, stopped_keeping)
        lines, results, skipped, passed, phases_s = run_profile(phases, ctx, hits, ended.extend)
        signal.signal(signal.SIGTERM, stopped)
        if hasattr(signal, 'SIGHUP'):
            signal.signal(signal.SIGHUP, stopped)
        ended = time.monotonic()
        lines = head + lines
        digests = {}
        final_files, f1 = source_fingerprint.compute(repo, digests=digests)
        # The keys also cover test inputs outside the shipping fingerprint.
        final_inputs = {}
        final_keys = cache_keys(doc, phases, repo, ctx, tools, inputs=final_inputs, index=clean_index(repo),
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
                suites = sorted(sid for sid in keys.keys() | final_keys.keys() if keys.get(sid) != final_keys.get(sid))
                lines.append(f'SOURCES-CHANGED affected suites ({len(suites)}): {json.dumps(suites[:DRIFT_LIMIT])}')
        # A suite whose inputs did not change during the run keeps its PASS.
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
            logs_kept=keep or not passed, suites=[dataclasses.asdict(r) for r in results], skipped_suites=skipped, selection=selection,
            cache=dict(enabled=not args.no_cache, reused=[r.id for r in results if r.cached]),
            timing=dict(queue_s=round(queued, 1), setup_s=setup_s, phases_s=phases_s, teardown_s=round(time.monotonic() - ended, 1)))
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

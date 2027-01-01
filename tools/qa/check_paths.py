#!/usr/bin/env python3
"""Static path checks. Exits 1 if any check fails.

usage: check_paths.py [<checkout>]
Every tracked symlink resolves, nothing tracked under docs/ or in code links into notes/, and every relative Markdown link
outside third-party vendor/ and references/ docs names a file.
"""
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[2]
# Records that keep historical paths on purpose: receipts and evidence are never rewritten after a move.
SKIP = re.compile(r'^(notes/|\.notes/)|/(evidence|revisions|receipts?)/|\.(md|tsv|log)$')
NOTES = r'(\]\(|["/])notes/'
LINK = re.compile(r'\]\(([^)\s#]+)(?:#[^)]*)?\)')


def git(command, *a, found_nothing=0):
    """The output. Any exit code but 0 and found_nothing ends the check: an empty output would pass it."""
    run = subprocess.run(['git', '-C', str(ROOT), command, '-z', *a], capture_output=True, encoding='utf-8', errors='replace')
    if run.returncode not in (0, found_nothing):
        sys.exit(f'CHECK-PATHS FAIL: git {command}: {run.stderr.strip()}')
    return run.stdout


def main():
    bad = 0
    staged = git('ls-files', '-s').split('\0')
    links = [l.split('\t', 1)[1] for l in staged if l.startswith('120000')]
    dead = [l for l in links if not (ROOT / l).exists()]
    print(f'symlinks: {len(links)} tracked, {len(dead)} dangling')
    for l in dead:
        print('  ' + l)
    bad |= bool(dead)
    hits = [h.split('\0') for h in git('grep', '-n', '-I', '-E', NOTES, found_nothing=1).split('\n') if h]
    notes = [f'{path}:{line}:{text}' for path, line, text in hits if (not SKIP.search(path) or path.startswith('docs/'))
             and re.search(NOTES, re.sub(r'\w+://[^\s)>"]+', '', text))]
    print(f'links into notes/: {len(notes)}')
    for h in notes[:40]:
        print('  ' + h[:200])
    bad |= bool(notes)
    broken = []
    for f in git('ls-files', '*.md').split('\0'):
        if '/vendor/' in f or '/references/' in f or not (ROOT / f).is_file():
            continue
        for target in LINK.findall((ROOT / f).read_text(errors='replace', encoding='utf-8')):
            # app: links open a page of the app, and <...> stands for a name.
            if '://' in target or '<' in target or target.startswith(('app:', 'mailto:', '/')):
                continue
            if not (ROOT / f).parent.joinpath(target).exists():
                broken.append(f'{f}: {target}')
    print(f'broken md links: {len(broken)}')
    for b in broken[:60]:
        print('  ' + b)
    bad |= bool(broken)
    print('CHECK-PATHS ' + ('FAIL' if bad else 'PASS'))
    sys.exit(1 if bad else 0)


main()

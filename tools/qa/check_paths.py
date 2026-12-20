#!/usr/bin/env python3
"""Static path checks. Exits 1 if any check fails.

usage: check_paths.py [--links]
  --links   also list Markdown links outside third-party vendor/ and references/ docs whose relative target does not exist.
Always checks: every tracked symlink resolves, and nothing tracked under docs/ or in code links into notes/.
"""
import argparse
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
# Records that keep historical paths on purpose: receipts and evidence are never rewritten after a move.
SKIP = re.compile(r'^(notes/|\.notes/)|/(evidence|revisions|receipts?)/|\.(md|tsv|log)$')
LINK = re.compile(r'\]\(([^)\s#]+)(?:#[^)]*)?\)')


def git(*a):
    return subprocess.run(['git', '-C', str(ROOT), *a], capture_output=True, text=True).stdout


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--links', action='store_true')
    a = ap.parse_args()
    bad = 0
    staged = git('ls-files', '-s').splitlines()
    links = [l.split('\t', 1)[1] for l in staged if l.startswith('120000')]
    dead = [l for l in links if not (ROOT / l).exists()]
    print(f'symlinks: {len(links)} tracked, {len(dead)} dangling')
    for l in dead:
        print('  ' + l)
    bad |= bool(dead)
    notes = [h for h in git('grep', '-n', '-I', '-E', r'(\]\(|["/])notes/').splitlines()
             if not SKIP.search(h.split(':', 1)[0]) or h.startswith('docs/')]
    notes = [h for h in notes if re.search(r'(^|[^.\w])notes/', h.split(':', 2)[2]) and '://' not in h]
    print(f'links into notes/: {len(notes)}')
    for h in notes[:40]:
        print('  ' + h[:200])
    bad |= bool(notes)
    if a.links:
        broken = []
        for f in git('ls-files', '*.md').splitlines():
            if '/vendor/' in f or '/references/' in f or not (ROOT / f).is_file():
                continue
            for target in LINK.findall((ROOT / f).read_text(errors='replace', encoding='utf-8')):
                if '://' in target or target.startswith(('mailto:', '/')):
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

"""Print each area's lines (product, test, style) and their change since a commit (default: the last release tag).

  line_budget.py [COMMIT]   nothing fails on these numbers
"""
import collections
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SKIP = re.compile(r'(^|/)(node_modules|third_party|ufbx|bc7enc|lzfse|volk|vulkan-headers)(/|\.[ch])|stb_image|generated')
CODE = re.compile(r'\.(ts|tsx|js|jsx|mjs|cjs|mts|py|swift|c|cc|cpp|cxx|h|hpp|hh|m|mm|metal|hlsl|glsl|cs|ps1|sh|bat)$')
STYLE = re.compile(r'\.(css|scss|less)$')
TEST = re.compile(r'(^|/)(tests?|Tests|__tests__|e2e|fixtures|[^/]*-tests)/|(^|/)test_[^/]*\.py$|_test\.(py|cpp|cc)$'
                  r'|\.(test|spec)\.[jt]sx?$|Tests?\.swift$')


def cell(repo, path):
    if SKIP.search(path) or not (CODE.search(path) or STYLE.search(path)):
        return None
    top = path.split('/')
    area = repo or '/'.join(top[:3 if top[1:2] == ['helpers'] else 2 if top[0] in ('app', 'agent') else 1])
    return area, 'style' if STYLE.search(path) else 'test' if TEST.search(path) else 'product'


def git(root, *args):
    return subprocess.run(['git', '-C', str(root), *args], capture_output=True, text=True, check=True).stdout


def main(argv):
    base = argv[1] if len(argv) > 1 else git(ROOT, 'describe', '--tags', '--abbrev=0').strip()
    now, change = collections.Counter(), collections.Counter()
    for root, name in (ROOT, ''), (ROOT / 'private', 'private'):
        if not (root / '.git').exists():
            continue
        for path in git(root, 'ls-files').splitlines():
            key, file = cell(name, path), root / path
            if key and file.is_file():
                now[key] += file.read_bytes().count(b'\n')
        if name:  # its history has no release tags
            continue
        for line in git(root, 'diff', '--numstat', '--no-renames', base).splitlines():
            added, removed, path = line.split('\t')
            if added != '-' and (key := cell(name, path)):
                change[key] += int(added) - int(removed)
    for area, kind in sorted(now):
        print(f'{area:24} {kind:8} {now[area, kind]:8,}' + ('' if area == 'private' else f' {change[area, kind]:+8,}'))
    print(f'{"all":33} {sum(now.values()):8,} {sum(change.values()):+8,}  since {base}')


if __name__ == '__main__':
    main(sys.argv)

"""Print each area's lines (product, test, style) and their change since a commit (default: the last release tag).

  line_budget.py [COMMIT]   nothing fails on these numbers
"""
import collections
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SKIP = re.compile(r'(^|/)(node_modules|third_party|ufbx|bc7enc|volk|vulkan-headers)(/|\.[ch])|stb_image|generated')
CODE = re.compile(r'\.(ts|tsx|js|jsx|mjs|cjs|mts|py|swift|c|cc|cpp|cxx|h|hpp|hh|m|mm|metal|hlsl|glsl|cs|ps1|sh|bat)$')
STYLE = re.compile(r'\.(css|scss|less)$')
TEST = re.compile(r'(^|/)(tests?|Tests|__tests__|e2e|fixtures|[^/]*-tests)/|(^|/)test_[^/]*\.py$|_test\.(py|cpp|cc)$'
                  r'|\.(test|spec)\.[jt]sx?$|Tests?\.swift$')


def cell(path):
    if SKIP.search(path) or not (CODE.search(path) or STYLE.search(path)):
        return None
    top = path.split('/')
    area = '/'.join(top[:3 if top[1:2] == ['helpers'] else 2 if top[0] in ('app', 'agent') else 1])
    return area, 'style' if STYLE.search(path) else 'test' if TEST.search(path) else 'product'


def git(root, *args):
    return subprocess.run(['git', '-C', str(root), *args], capture_output=True, encoding='utf-8', check=True).stdout


def main(argv):
    base = argv[1] if len(argv) > 1 else git(ROOT, 'describe', '--tags', '--abbrev=0').strip()
    now, change = collections.Counter(), collections.Counter()
    for path in git(ROOT, 'ls-files', '-z').split('\0')[:-1]:
        key, file = cell(path), ROOT / path
        if key and file.is_file():
            now[key] += file.read_bytes().count(b'\n')
    for line in git(ROOT, 'diff', '--numstat', '-z', '--no-renames', base).split('\0')[:-1]:
        added, removed, path = line.split('\t', 2)
        if added != '-' and (key := cell(path)):
            change[key] += int(added) - int(removed)
    for area, kind in sorted(now):
        print(f'{area:24} {kind:8} {now[area, kind]:8,} {change[area, kind]:+8,}')
    print(f'{"all":33} {sum(now.values()):8,} {sum(change.values()):+8,}  since {base}')


if __name__ == '__main__':
    main(sys.argv)

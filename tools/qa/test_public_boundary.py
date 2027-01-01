"""Whole-tree checks for the public repository and its platform boundaries."""
import glob
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'tools/release'))
import build_components
import source_fingerprint
import xplat_guard

# `/private/tmp`, `/private/var` and other absolute macOS paths do not match.
REFERENCE = re.compile(r'(?<![\w./-])private/')
# The extension points public code looks for when they exist.
ALLOWED_REFERENCES = (
    'private/gate-suites.json',
    'private/release/release.json',
    'private/windows/host.json',
    'private/renderer',  # the renderer's sources; a public checkout builds without them
    'private/remote',  # the Windows build-host runner
    'private/qa-tools/repo_sync.py',  # pushes main to the two GitHub repositories
)
ALLOWED_FILES = (
    'tools/qa/test_public_boundary.py',
)
# Relative specifiers vite and esbuild follow: from, import(), new URL(), CSS url() and @import, and import.meta.glob's patterns.
IMPORT = re.compile(r"""(?:\bfrom|\bimport\s*\(?|new URL\(|url\(|@import)\s*['"`](\.\.?/[^'"`\n]+)['"`]""")
GLOB = re.compile(r"""import\.meta\.glob(?:<[^>]*>)?\(\s*(\[[^\]]*\]|['"`][^'"`\n]+['"`])""")
QUOTED = re.compile(r"""['"`](\.\.?/[^'"`\n]+)['"`]""")
SOURCE_SUFFIXES = ('.ts', '.tsx', '.mts', '.mjs', '.js', '.cjs', '.css', '.html')
RESOLVED_SUFFIXES = ('', '.ts', '.tsx', '.mts', '.js', '.mjs', '/index.ts', '/index.tsx')


def public_files():
    listed = subprocess.run(['git', '-C', str(REPO), 'ls-files', '-z'], check=True, capture_output=True, text=True).stdout
    return [rel for rel in listed.split('\0') if rel and not rel.startswith(('private/', '.claude/')) and rel != 'AGENTS.md']


def text_of(path):
    try:
        data = path.read_bytes()
    except (FileNotFoundError, IsADirectoryError):
        return None
    if b'\0' in data[:8192]:
        return None
    try:
        return data.decode('utf-8')
    except UnicodeDecodeError:
        return None


def braces(pattern):
    match = re.search(r'\{([^{}]*)\}', pattern)
    if not match:
        return [pattern]
    return [each for choice in match.group(1).split(',') for each in braces(pattern[:match.start()] + choice + pattern[match.end():])]


def imported(path, tracked):
    """The tracked files that path's relative imports and globs name."""
    text = path.read_text(encoding='utf-8')
    found = set()
    for spec in [*IMPORT.findall(text), *(each for group in GLOB.findall(text) for each in QUOTED.findall(group))]:
        target = os.path.normpath(path.parent / spec.split('?')[0])
        if '*' in target:
            hits = [hit for each in braces(target) for hit in glob.glob(each, recursive=True)]
        else:
            hits = [target + suffix for suffix in RESOLVED_SUFFIXES]
        for hit in hits:
            if Path(hit).is_relative_to(REPO) and (relative := Path(hit).relative_to(REPO).as_posix()) in tracked:
                found.add(relative)
                if '*' not in target:
                    break
    return found


class PublicBoundary(unittest.TestCase):
    def test_windows_paths_and_platform_boundaries(self):
        self.assertEqual(xplat_guard.violations(REPO), [])

    def test_markdown_links_name_files(self):
        def check(*root):
            return subprocess.run([sys.executable, '-I', str(REPO / 'tools/qa/check_paths.py'), *root], capture_output=True,
                                  text=True, encoding='utf-8')
        here = check()
        self.assertEqual(here.returncode, 0, here.stdout)
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, 'a.md').write_text('[a](app:settings/voice) [b](a.md#top) [c](gone.md#top)\n', encoding='utf-8')
            subprocess.run(['git', 'init', '-q'], cwd=tmp, check=True)
            subprocess.run(['git', 'add', 'a.md'], cwd=tmp, check=True)
            broken = check(tmp)
            Path(tmp, 'docs').mkdir()
            Path(tmp, 'docs/a.md').write_text('[site](https://example.com) and [plan](%s/plan.md)\n' % 'notes', encoding='utf-8')
            subprocess.run(['git', 'add', 'docs'], cwd=tmp, check=True)
            self.assertIn('links into notes/: 1\n', check(tmp).stdout)
            Path(tmp, '.git/index').write_bytes(b'cut')
            unread = check(tmp)
        self.assertEqual(unread.returncode, 1, unread.stdout)
        self.assertEqual(broken.returncode, 1)
        self.assertIn('broken md links: 1\n  a.md: gone.md\n', broken.stdout)

    def test_public_files_do_not_reference_private(self):
        hits = []
        for rel in public_files():
            if rel in ALLOWED_FILES:
                continue
            text = text_of(REPO / rel)
            if text is None:
                continue
            for number, line in enumerate(text.splitlines(), 1):
                for match in REFERENCE.finditer(line):
                    if not line.startswith(ALLOWED_REFERENCES, match.start()):
                        hits.append(f'{rel}:{number}: {line}')
                        break
        self.assertEqual(hits, [], '\n' + '\n'.join(hits))

    def test_the_fingerprint_hashes_every_tracked_shipping_file_and_only_shipping_files(self):
        tracked = subprocess.run(['git', '-C', str(REPO), 'ls-files', '-z'], check=True, capture_output=True,
                                 text=True, encoding='utf-8', errors='replace').stdout.split('\0')
        files = source_fingerprint.source_files(REPO, profile_dirs=False)
        self.assertEqual(sorted(p for p in tracked if p and source_fingerprint.shipping_path(p) and p not in files), [])
        self.assertEqual(sorted(p for p in files if not p.startswith('@') and not source_fingerprint.shipping_path(p)), [])
        # The build downloads the previous release through it to make the delta package.
        self.assertTrue(source_fingerprint.shipping_path('tools/release/publish_github.py'))

    def test_the_fingerprint_hashes_every_checkout_file_the_release_build_reads(self):
        # What the web build and the shell's bundle import from the fingerprinted sources, and what build_components stages.
        tracked = set(public_files())
        files = source_fingerprint.source_files(REPO, profile_dirs=False)
        read = {target for name in files if name.startswith(('web/', 'app/electron/')) and name.endswith(SOURCE_SUFFIXES)
                for target in imported(REPO / name, tracked)}
        with tempfile.TemporaryDirectory() as tmp:
            for stage, source in ((build_components.stage_docs, 'docs'), (build_components.stage_mocap, 'mocap'), (build_components.stage_motion, 'motion'),
                                  (build_components.stage_agentd, 'agent/agentd')):
                stage(Path(tmp, source))
                read |= {f'{source}/{p.relative_to(Path(tmp, source)).as_posix()}' for p in Path(tmp, source).rglob('*') if p.is_file()}
        self.assertEqual(sorted(p for p in read if p not in files), [])

    def test_cross_component_identifiers(self):
        ids = json.loads((REPO / "protocol/ids.json").read_text(encoding="utf-8"))
        for key, files in ids["copies"].items():
            value = ids
            for part in key.split("."):
                value = value[part]
            for rel in files:
                with self.subTest(key=key, file=rel):
                    self.assertRegex((REPO / rel).read_text(encoding="utf-8"), rf"(?<![\w.]){re.escape(str(value))}(?![\w])")

    def test_release_lists_ship_no_private_file(self):
        lists = dict(SCOPES=source_fingerprint.SCOPES, EXTRA_FILES=source_fingerprint.EXTRA_FILES)
        # The fingerprint hashes the renderer's sources where a checkout has them; nothing else private.
        hits = [f'{name}: {path}' for name, paths in lists.items() for path in paths
                if path.startswith('private/') and not path.startswith(source_fingerprint.RENDERER + '/')]
        profile = json.loads((REPO / 'app/packaging/release.json').read_text(encoding='utf-8'))
        hits += [f'app/packaging/release.json {key}: {profile[key]}' for key in ('character_catalog', 'ui_art', 'output_root')
                 if profile[key] is not None and profile[key].startswith('private/')]
        self.assertEqual(hits, [])
        self.assertFalse(source_fingerprint.shipping_path('private/x'))
        self.assertTrue(source_fingerprint.shipping_path(source_fingerprint.RENDERER + '/host/Sources/MetalAvatarHost/App/Host.swift'))


if __name__ == '__main__':
    unittest.main()

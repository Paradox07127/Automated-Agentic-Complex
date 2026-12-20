"""Whole-tree checks for the public repository and its platform boundaries."""
import json
from pathlib import Path
import re
import subprocess
import sys
import unittest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'tools/release'))
import source_fingerprint
import xplat_guard

# `/private/tmp`, `/private/var` and other absolute macOS paths do not match.
REFERENCE = re.compile(r'(?<![\w./-])private/')
# The extension points public code looks for when they exist.
ALLOWED_REFERENCES = (
    'private/suites.json',
    'private/release/release.json',
    'private/windows/host.json',
    'private/renderer',  # the renderer's sources; a public checkout builds without them
    'private/remote',  # the Windows build-host runner
)
ALLOWED_FILES = (
    'tools/qa/test_public_boundary.py',
)


def public_files():
    listed = subprocess.run(['git', '-C', str(REPO), 'ls-files', '-z'], check=True, capture_output=True, text=True).stdout
    return [rel for rel in listed.split('\0') if rel and not rel.startswith('private/')]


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


class PublicBoundary(unittest.TestCase):
    def test_windows_paths_and_platform_boundaries(self):
        self.assertEqual(xplat_guard.violations(REPO), [])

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

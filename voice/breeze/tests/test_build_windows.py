"""build_windows.py's import check on dumpbin /dependents output, and its patches as lock.json pins them."""
import hashlib
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import build_windows  # noqa: E402

# dumpbin /nologo /dependents of an exe that delay-loads vulkan-1.dll; {vulkan} is where an exe without /DELAYLOAD lists it.
DUMPBIN = '''
Dump of file C:\\build\\breeze-server.exe

File Type: EXECUTABLE IMAGE

  Image has the following dependencies:

    KERNEL32.dll
    MSVCP140.dll
    VCRUNTIME140.dll
    api-ms-win-crt-runtime-l1-1-0.dll
{vulkan}
  Image has the following delay load dependencies:

    vulkan-1.dll

  Summary

        1000 .data
       3A000 .text
'''


class CheckImportsTest(unittest.TestCase):
    def check(self, listed):
        system = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (system / 'System32').mkdir()
        for name in ('KERNEL32.dll', 'vulkan-1.dll'):
            (system / 'System32' / name).touch()
        with mock.patch.dict(build_windows.os.environ, {'SystemRoot': str(system)}), \
                mock.patch.object(build_windows, 'run', return_value=types.SimpleNamespace(stdout=listed)):
            build_windows.check_imports([Path('breeze-server.exe')], {})

    def test_a_delay_loaded_vulkan_passes(self):
        self.check(DUMPBIN.format(vulkan=''))

    def test_vulkan_as_a_normal_import_fails(self):
        with self.assertRaises(SystemExit) as caught:
            self.check(DUMPBIN.format(vulkan='    vulkan-1.dll\n'))
        self.assertIn('vulkan-1.dll', str(caught.exception))

    def test_a_dll_windows_does_not_have_still_fails(self):
        with self.assertRaises(SystemExit) as caught:
            self.check(DUMPBIN.format(vulkan='    libgomp-1.dll\n'))
        self.assertIn('libgomp-1.dll', str(caught.exception))


class LockTest(unittest.TestCase):
    def test_every_patch_is_pinned_with_its_sha256(self):
        pinned = build_windows.LOCK['patches']['Breeze-TTS-2.cpp']
        self.assertEqual([p['file'] for p in pinned], sorted(f'patches/{p.name}' for p in (HERE / 'patches').glob('*.patch')))
        for patch in pinned:
            self.assertEqual(hashlib.sha256((HERE / patch['file']).read_bytes()).hexdigest(), patch['sha256'], patch['file'])


if __name__ == '__main__':
    unittest.main()

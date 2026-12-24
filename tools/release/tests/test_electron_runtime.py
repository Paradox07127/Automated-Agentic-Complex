import hashlib
import io
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from electron_runtime import prepare

ARCHIVE = 'electron-v45.4.1-darwin-arm64.zip'
URL = 'https://github.com/electron/electron/releases/download/v45.4.1/' + ARCHIVE
WINDOWS_ARCHIVE = 'electron-v45.4.1-win32-x64.zip'
DITTO = unittest.skipIf(sys.platform == 'win32', 'unpacking the macOS release needs /usr/bin/ditto')


def entry(archive, name, mode, data):
    info = zipfile.ZipInfo(name); info.create_system = 3; info.external_attr = mode << 16
    archive.writestr(info, data)


def synthetic_zip():
    """Official layout in miniature: framework links, an executable and the license."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w') as archive:
        entry(archive, 'LICENSE', stat.S_IFREG | 0o644, 'synthetic license')
        entry(archive, 'Electron.app/Contents/MacOS/Electron', stat.S_IFREG | 0o755, 'synthetic executable')
        framework = 'Electron.app/Contents/Frameworks/Electron Framework.framework/'
        entry(archive, framework + 'Versions/A/Electron Framework', stat.S_IFREG | 0o755, 'synthetic library')
        entry(archive, framework + 'Versions/Current', stat.S_IFLNK | 0o755, 'A')
        entry(archive, framework + 'Electron Framework', stat.S_IFLNK | 0o755, 'Versions/Current/Electron Framework')
    return buffer.getvalue()


def synthetic_windows_zip():
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w') as archive:
        archive.writestr('LICENSE', 'synthetic license')
        archive.writestr('electron.exe', 'synthetic executable')
        archive.writestr('locales/en-US.pak', 'synthetic locale')
    return buffer.getvalue()


def fixture_root(directory, sha256=None, data=None, windows=None):
    lock = {'schema': 'endfield-electron-runtime/v1', 'version': '45.4.1', 'platform': 'darwin-arm64',
            'archive': ARCHIVE, 'url': URL, 'sha256': sha256 or hashlib.sha256(data).hexdigest()}
    if windows is not None:
        lock['platforms'] = {'win32-x64': {'archive': WINDOWS_ARCHIVE, 'sha256': hashlib.sha256(windows).hexdigest(),
                                           'url': 'https://github.com/electron/electron/releases/download/v45.4.1/' + WINDOWS_ARCHIVE}}
    path = directory / 'app/packaging/electron-runtime.lock.json'; path.parent.mkdir(parents=True)
    path.write_text(json.dumps(lock), encoding='utf-8')
    return directory


def serve(data):
    return patch('harness_runtime.urllib.request.urlopen', side_effect=lambda *args, **kwargs: io.BytesIO(data))


class ElectronRuntimeTests(unittest.TestCase):
    def test_hash_mismatch_fails_and_keeps_no_archive(self):
        data = synthetic_zip()
        with tempfile.TemporaryDirectory() as temporary:
            root = fixture_root(Path(temporary) / 'root', sha256='0' * 64); cache = Path(temporary) / 'cache'
            with serve(data), self.assertRaisesRegex(ValueError, 'download_hash_mismatch'):
                prepare(cache, root, platform='darwin-arm64')
            self.assertEqual(list(cache.iterdir()), [])

    @DITTO
    def test_prepare_keeps_framework_links_and_executable_bits(self):
        data = synthetic_zip()
        with tempfile.TemporaryDirectory() as temporary:
            root = fixture_root(Path(temporary) / 'root', data=data)
            with serve(data): app, _ = prepare(Path(temporary) / 'cache', root, platform='darwin-arm64')
            with patch('harness_runtime.urllib.request.urlopen', side_effect=AssertionError('downloaded again')):
                self.assertEqual(prepare(Path(temporary) / 'cache', root, platform='darwin-arm64')[0], app)
            framework = app / 'Contents/Frameworks/Electron Framework.framework'
            self.assertEqual(os.readlink(framework / 'Versions/Current'), 'A')
            self.assertEqual(os.readlink(framework / 'Electron Framework'), 'Versions/Current/Electron Framework')
            self.assertTrue(os.access(app / 'Contents/MacOS/Electron', os.X_OK))

    def test_a_download_that_was_cut_is_tried_again(self):
        data, windows = synthetic_zip(), synthetic_windows_zip()
        with tempfile.TemporaryDirectory() as temporary:
            root = fixture_root(Path(temporary) / 'root', data=data, windows=windows)
            answers = [io.BytesIO(windows[:40]), OSError('reset'), io.BytesIO(windows)]
            with patch('harness_runtime.urllib.request.urlopen', side_effect=answers):
                app, _ = prepare(Path(temporary) / 'cache', root, platform='win32-x64')
            self.assertTrue((app / 'electron.exe').is_file())

    def test_windows_release_unpacks_to_a_root_with_electron_exe(self):
        data, windows = synthetic_zip(), synthetic_windows_zip()
        with tempfile.TemporaryDirectory() as temporary:
            root = fixture_root(Path(temporary) / 'root', data=data, windows=windows)
            with serve(windows): app, _ = prepare(Path(temporary) / 'cache', root, platform='win32-x64')
            self.assertEqual((app / 'electron.exe').read_text(encoding='utf-8'), 'synthetic executable')


if __name__ == '__main__': unittest.main()

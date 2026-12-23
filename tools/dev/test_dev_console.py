import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import dev_console as dc

FIXTURE_LIBRARY = Path(__file__).resolve().parents[2] / 'protocol/character-library/fixtures/library'


class DevCatalogTest(unittest.TestCase):
    """The console's imports go to its own copy of the release library, never into the release library."""

    def setUp(self):
        self.tmp = tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (tmp / 'release.json').write_text('{"character_catalog": "library/current.json"}', encoding='utf-8')
        for name, value in {'RUN': tmp, 'MAIN': tmp, 'default_profile': lambda root: tmp / 'release.json',
                            'DEV_LIBRARY': tmp / 'dev-library',
                            'CATALOG': str(tmp / 'dev-library/current.json')}.items():
            self.enterContext(mock.patch.object(dc, name, value))

    def test_the_release_library_is_never_written_and_the_copy_keeps_imports(self):
        release = self.tmp / 'library'
        shutil.copytree(FIXTURE_LIBRARY, release)
        doc = json.loads((release / 'current.json').read_text(encoding='utf-8'))
        doc['unpacked'] = False
        (release / 'current.json').write_text(json.dumps(doc), encoding='utf-8')
        with mock.patch.object(dc, 'PYTHON', sys.executable):
            catalog = Path(dc.dev_catalog())
            self.assertEqual(catalog, dc.DEV_LIBRARY / 'current.json')
            (dc.DEV_LIBRARY / 'mmd-library').mkdir()
            dc.dev_catalog()
            self.assertTrue((dc.DEV_LIBRARY / 'mmd-library').is_dir())
            self.assertEqual(sorted(p.name for p in release.iterdir()), ['current.json', 'packages'])
            self.assertIs(json.loads((release / 'current.json').read_text(encoding='utf-8'))['unpacked'], False)


class RefusalTest(unittest.TestCase):
    def test_refuses_the_installed_apps_dirs(self):
        home = Path('/Users/u')
        ok = (Path('/repo/.local/cache/dev-console/support'), Path('/repo/.local/cache/dev-console/agentd-state'))
        self.assertIsNone(dc.check_isolated(*ok, [], home))
        for support in (home / 'Library/Application Support/Agentic Complex', home / 'Library/Application Support/Agentic Complex/x',
                        home / 'Library/Application Support/local.agenticcomplex.companion'):
            with self.assertRaises(dc.Refused):
                dc.check_isolated(support, ok[1], [], home)
        with self.assertRaises(dc.Refused):
            dc.check_isolated(ok[0], home / 'Library/Application Support/AgenticComplex/agentd', [], home)
        with self.assertRaisesRegex(dc.Refused, '--config'):
            dc.check_isolated(*ok, ['--config', '/x/config.json'], home)


class WindowsTest(unittest.TestCase):
    """The Windows seam, with the platform passed in, so it runs on macOS too."""

    def test_refuses_the_installed_apps_dirs(self):
        home = 'C:\\Users\\u'
        env = {'APPDATA': 'C:\\Users\\u\\AppData\\Roaming', 'LOCALAPPDATA': 'C:\\Users\\u\\AppData\\Local'}
        ok = ('C:\\repo\\.local\\cache\\dev-console\\support', 'C:\\repo\\.local\\cache\\dev-console\\agentd-state')
        self.assertIsNone(dc.check_isolated(*ok, [], home, 'win32', env))
        self.assertIsNone(dc.check_isolated('C:\\Users\\u\\AppData\\Roaming\\Agentic Complex Dev', ok[1], [], home, 'win32', env))
        for support in ('c:\\users\\u\\appdata\\roaming\\agentic complex', 'C:\\Users\\u\\AppData\\Roaming\\Agentic Complex\\x',
                        'C:\\Users\\u\\AppData\\Roaming\\local.agenticcomplex.companion',
                        'C:/Users/u/AppData/Local/Agentic Complex/agentd'):
            with self.subTest(support=support), self.assertRaises(dc.Refused):
                dc.check_isolated(support, ok[1], [], home, 'win32', env)
        # Without APPDATA and LOCALAPPDATA, the same directories under the home directory.
        with self.assertRaises(dc.Refused):
            dc.check_isolated(ok[0], 'C:\\Users\\u\\AppData\\Local\\Agentic Complex\\agentd', [], home, 'win32', {})

    def test_a_link_into_the_installed_apps_dir_is_inside_it(self):
        # A symlink stands in for a Windows junction here; os.path.realpath resolves both.
        with tempfile.TemporaryDirectory() as tmp:
            installed, other = Path(tmp) / 'Agentic Complex', Path(tmp) / 'dev'
            (installed / 'agentd').mkdir(parents=True); other.mkdir()
            link = Path(tmp) / 'Agentic Complex Dev'; link.symlink_to(installed, target_is_directory=True)
            self.assertTrue(dc.inside(link / 'agentd', installed, 'win32'))
            self.assertFalse(dc.inside(other, installed, 'win32'))


class GateTest(unittest.TestCase):
    def setUp(self):
        self.gate_logs = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='host-gate.')))
        logs = Path(self.enterContext(tempfile.TemporaryDirectory())) / 'logs'
        self.enterContext(mock.patch.object(dc, 'GATE_DAEMON_LOGS', logs))

    def test_only_a_gate_log_dir_or_a_daemon_receipt_dir_is_served(self):
        dc.GATE_DAEMON_LOGS.mkdir(parents=True)
        inside = dc.GATE_DAEMON_LOGS / 'x.log'
        inside.write_text('FAIL: a\n', encoding='utf-8')
        self.assertTrue(dc.gate_log_allowed(inside))
        self.assertTrue(dc.gate_log_allowed(self.gate_logs / 'web-visual.log'))
        for refused in ('/etc/passwd', str(dc.GATE_DAEMON_LOGS / '..' / '..' / '..' / '.git/config'),
                        str(self.gate_logs / '..' / 'other' / 'x.log'), str(self.gate_logs / '..' / '..' / '..' / 'etc/passwd')):
            self.assertFalse(dc.gate_log_allowed(refused), refused)

if __name__ == '__main__':
    unittest.main()

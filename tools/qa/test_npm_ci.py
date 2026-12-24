"""tools/platform/npm_ci.py with a stub npm."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

NPM_CI = Path(__file__).resolve().parents[1] / 'platform/npm_ci.py'
# Empties node_modules as npm ci does, notes the call, installs, and fails half-way while <package>/../stop exists.
NPM = '''#!/bin/sh
rm -rf node_modules && mkdir node_modules && echo "$@" >> ../calls
if [ -e ../stop ]; then exit 1; fi
cp package-lock.json node_modules/.package-lock.json
'''


class NpmCiTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.package = self.tmp / 'web'
        for path in (self.package, self.tmp / 'bin'):
            path.mkdir()
        (self.package / 'package.json').write_text('{}', encoding='utf-8')
        self.lock('one')
        (self.tmp / 'bin/npm').write_text(NPM, encoding='utf-8')
        (self.tmp / 'bin/npm').chmod(0o755)

    def lock(self, text):
        (self.package / 'package-lock.json').write_text(text, encoding='utf-8')

    def install(self, force=''):
        """(exit code, whether npm ran)"""
        calls = self.tmp / 'calls'
        calls.unlink(missing_ok=True)
        env = dict(os.environ, PATH=f'{self.tmp}/bin:{os.environ["PATH"]}', AAC_NPM_FORCE=force)
        done = subprocess.run([sys.executable, '-I', str(NPM_CI), str(self.package)], env=env, capture_output=True, text=True)
        return done.returncode, calls.exists()

    def test_packages_are_installed_again_only_when_their_lock_or_what_is_installed_changed_or_the_last_install_stopped(self):
        self.assertEqual([self.install(), self.install()], [(0, True), (0, False)])
        self.lock('two')
        (self.tmp / 'stop').touch()
        self.assertEqual(self.install(), (1, True))
        (self.tmp / 'stop').unlink()
        self.assertEqual([self.install(), self.install()], [(0, True), (0, False)])
        self.lock('one')
        self.assertEqual(self.install(), (0, True))
        self.assertEqual(self.install(force='1'), (0, True))
        installed = self.package / 'node_modules/.package-lock.json'
        # As `npm install --no-save` of another version leaves it.
        installed.write_text('other', encoding='utf-8')
        self.assertEqual([self.install(), self.install()], [(0, True), (0, False)])
        installed.unlink()
        self.assertEqual(self.install(), (0, True))


if __name__ == '__main__':
    unittest.main()

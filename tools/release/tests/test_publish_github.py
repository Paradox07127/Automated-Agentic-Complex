import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import component_index
import publish_github
import release

VERSION = '0.3.0-20261203.91503'


class PublishGithubTests(unittest.TestCase):
    def releases(self, root, channel):
        path = Path(root) / channel; path.mkdir()
        for name in (f'releases.{channel}.json', f'assets.{channel}.json', f'AgenticComplex-{VERSION}-{channel}-full.nupkg'):
            (path / name).write_text('{}')
        return path

    def test_each_platform_uploads_under_one_tag_published_merged_and_not_a_prerelease(self):
        with tempfile.TemporaryDirectory() as tmp:
            win, mac = self.releases(tmp, 'win-x64-stable'), self.releases(tmp, 'osx-arm64-stable')
            run = mock.Mock(return_value=subprocess.CompletedProcess([], 0))
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                publish_github.publish(VERSION, [win, mac], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run)
            self.assertEqual([c.args[0] for c in run.call_args_list[:2]], [
                ['/tools/vpk', 'upload', 'github', '--repoUrl', 'https://github.com/example/test-releases', '--outputDir', str(directory),
                 '--channel', channel, '--publish', '--merge', '--releaseName', VERSION, '--tag', 'v' + VERSION,
                 '--skip-updates', '--legacyConsole']
                for directory, channel in ((win, 'win-x64-stable'), (mac, 'osx-arm64-stable'))])
            for call in run.call_args_list:
                self.assertNotIn('--pre', call.args[0])
                # vpk takes the token from its environment; it is in no argument.
                self.assertFalse([part for part in call.args[0] if 'secret-token' in part])
                self.assertEqual((call.kwargs['env']['VPK_TOKEN'], call.kwargs['check']), ('secret-token', True))

    def test_a_beta_channel_is_published_as_a_prerelease(self):
        with tempfile.TemporaryDirectory() as tmp:
            win, mac = self.releases(tmp, 'win-x64-beta'), self.releases(tmp, 'osx-arm64-beta')
            run = mock.Mock(return_value=subprocess.CompletedProcess([], 0))
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                publish_github.publish(VERSION, [win, mac], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run)
            for call in run.call_args_list[:2]:
                self.assertEqual(call.args[0][call.args[0].index('--publish'):call.args[0].index('--merge')], ['--publish', '--pre'])

    def test_the_dmg_joins_the_same_release_after_the_feeds_with_the_same_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            mac = self.releases(tmp, 'osx-arm64-stable')
            run = mock.Mock(return_value=subprocess.CompletedProcess([], 0))
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                publish_github.publish(VERSION, [mac], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run,
                                       dmg=Path(tmp) / 'Agentic Complex.dmg')
            last = run.call_args_list[-1]
            self.assertEqual(last.args[0], ['gh', 'release', 'upload', 'v' + VERSION, str(Path(tmp) / 'Agentic Complex.dmg'),
                                            '--repo', 'example/test-releases', '--clobber'])
            self.assertEqual(last.kwargs['env']['GH_TOKEN'], 'secret-token')

    def test_the_component_index_a_packaged_app_fetches_joins_the_release_with_the_same_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            mac = self.releases(tmp, 'osx-arm64-stable')
            uploaded = {}

            def run(command, **kwargs):
                if command[:3] == ['gh', 'release', 'upload']:
                    uploaded[Path(command[4]).name] = (json.loads(Path(command[4]).read_text()), command, kwargs)
                return subprocess.CompletedProcess(command, 0)
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                publish_github.publish(VERSION, [mac], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run)
            # app/electron/src/main/index.ts: <repo>/releases/latest/download/components-index.json
            doc, command, kwargs = uploaded['components-index.json']
            self.assertEqual((doc['schema'], doc['components']), (component_index.SCHEMA, []))
            self.assertEqual(command[:4] + command[5:], ['gh', 'release', 'upload', 'v' + VERSION,
                                                         '--repo', 'example/test-releases', '--clobber'])
            self.assertEqual(kwargs['env']['GH_TOKEN'], 'secret-token')

    def test_a_stable_release_also_carries_its_feed_as_the_beta_feed_and_a_beta_one_does_not(self):
        with tempfile.TemporaryDirectory() as tmp:
            win, mac = self.releases(tmp, 'win-x64-stable'), self.releases(tmp, 'osx-arm64-beta')
            (win / 'releases.win-x64-stable.json').write_text('{"Assets": [{"Version": "%s"}]}' % VERSION)
            uploaded = {}

            def run(command, **kwargs):
                if command[:3] == ['gh', 'release', 'upload']:
                    uploaded[Path(command[4]).name] = (Path(command[4]).read_text(), command, kwargs)
                return subprocess.CompletedProcess(command, 0)
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                publish_github.publish(VERSION, [win, mac], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run)
            # A 开发版 updater reads releases.<arch>-beta.json across every release, prereleases too.
            text, command, kwargs = uploaded['releases.win-x64-beta.json']
            self.assertEqual(text, (win / 'releases.win-x64-stable.json').read_text())
            self.assertEqual(command[:4] + command[5:], ['gh', 'release', 'upload', 'v' + VERSION,
                                                         '--repo', 'example/test-releases', '--clobber'])
            self.assertEqual(kwargs['env']['GH_TOKEN'], 'secret-token')
            self.assertNotIn('releases.osx-arm64-beta.json', uploaded)

    def test_without_a_token_or_with_a_directory_lacking_one_feed_nothing_is_uploaded(self):
        with tempfile.TemporaryDirectory() as tmp:
            win = self.releases(tmp, 'win-x64-stable'); empty = Path(tmp) / 'empty'; empty.mkdir()
            run = mock.Mock()
            with mock.patch.dict('os.environ', {}, clear=True), self.assertRaisesRegex(ValueError, '^VPK_TOKEN is not set$'):
                publish_github.publish(VERSION, [win], vpk=Path('/tools/vpk'), run=run)
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 't'}), self.assertRaisesRegex(ValueError, 'not one releases'):
                publish_github.publish(VERSION, [win, empty], vpk=Path('/tools/vpk'), run=run)
            run.assert_not_called()

    def test_without_vpk_the_one_release_py_installs_runs_in_its_environment(self):
        with tempfile.TemporaryDirectory() as tmp:
            mac = self.releases(tmp, 'osx-arm64-stable')
            run = mock.Mock()
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 't'}), \
                    mock.patch.object(release, 'prepare_vpk', return_value=(Path('/cache/vpk'), {'DOTNET_ROOT': '/cache/sdk'})) as prepare:
                publish_github.publish(VERSION, [mac], run=run)
            prepare.assert_called_once_with(publish_github.ROOT / '.local/cache/velopack')
            feed = run.call_args_list[0]
            self.assertEqual(feed.args[0][:4], ['/cache/vpk', 'upload', 'github', '--repoUrl'])
            self.assertEqual(feed.args[0][4], publish_github.DEFAULT_REPO)
            self.assertEqual(feed.kwargs['env']['DOTNET_ROOT'], '/cache/sdk')


if __name__ == '__main__':
    unittest.main()

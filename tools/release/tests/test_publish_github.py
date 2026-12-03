from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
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
            self.assertEqual([c.args[0] for c in run.call_args_list], [
                ['/tools/vpk', 'upload', 'github', '--repoUrl', 'https://github.com/example/test-releases', '--outputDir', str(directory),
                 '--channel', channel, '--publish', '--merge', '--releaseName', VERSION, '--tag', 'v' + VERSION,
                 '--skip-updates', '--legacyConsole']
                for directory, channel in ((win, 'win-x64-stable'), (mac, 'osx-arm64-stable'))])
            for call in run.call_args_list:
                self.assertNotIn('--pre', call.args[0])
                # vpk takes the token from its environment; it is in no argument.
                self.assertFalse([part for part in call.args[0] if 'secret-token' in part])
                self.assertEqual((call.kwargs['env']['VPK_TOKEN'], call.kwargs['check']), ('secret-token', True))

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

    def test_the_default_repository_is_the_one_the_app_updates_from(self):
        build = (Path(__file__).resolve().parents[3] / 'app/electron/build.mjs').read_text()
        self.assertIn(f"process.env.AAC_UPDATE_REPO || '{publish_github.DEFAULT_REPO}'", build)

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
            self.assertEqual(run.call_args.args[0][:4], ['/cache/vpk', 'upload', 'github', '--repoUrl'])
            self.assertEqual(run.call_args.args[0][4], publish_github.DEFAULT_REPO)
            self.assertEqual(run.call_args.kwargs['env']['DOTNET_ROOT'], '/cache/sdk')


if __name__ == '__main__':
    unittest.main()

import io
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
            (path / name).write_text('{}', encoding='utf-8')
        return path

    def test_each_platform_uploads_under_one_tag_into_one_merged_draft_and_not_a_prerelease(self):
        with tempfile.TemporaryDirectory() as tmp:
            win, mac = self.releases(tmp, 'win-x64-stable'), self.releases(tmp, 'osx-arm64-stable')
            run = mock.Mock(return_value=subprocess.CompletedProcess([], 0))
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                publish_github.publish(VERSION, [win, mac], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run)
            for call in run.call_args_list[:2]:
                self.assertIn('--merge', call.args[0])
                self.assertEqual(call.args[0][call.args[0].index('--tag') + 1], 'v' + VERSION)
            for call in run.call_args_list:
                self.assertNotIn('--pre', call.args[0])
                # Without --publish the release stays a draft: neither vpk nor gh publishes it.
                self.assertNotIn('--publish', call.args[0])
                self.assertNotEqual(call.args[0][:3], ['gh', 'release', 'edit'])
                # vpk takes the token from its environment; it is in no argument.
                self.assertFalse([part for part in call.args[0] if 'secret-token' in part])
                self.assertEqual((call.kwargs['env']['VPK_TOKEN'], call.kwargs['check']), ('secret-token', True))

    def test_a_beta_channel_is_drafted_as_a_prerelease(self):
        with tempfile.TemporaryDirectory() as tmp:
            win, mac = self.releases(tmp, 'win-x64-beta'), self.releases(tmp, 'osx-arm64-beta')
            run = mock.Mock(return_value=subprocess.CompletedProcess([], 0))
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                publish_github.publish(VERSION, [win, mac], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run)
            for call in run.call_args_list[:2]:
                self.assertEqual(call.args[0][call.args[0].index('--channel') + 2:call.args[0].index('--merge')], ['--pre'])

    def test_publish_makes_the_draft_public_last_with_its_title_notes_and_the_channel_s_prerelease_flag(self):
        with tempfile.TemporaryDirectory() as tmp:
            win = self.releases(tmp, 'win-x64-stable'); notes = Path(tmp) / 'notes.md'; notes.write_text('notes', encoding='utf-8')
            run = mock.Mock(return_value=subprocess.CompletedProcess([], 0))
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                publish_github.publish(VERSION, [win], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run,
                                       dmg=Path(tmp) / 'Agentic Complex.dmg', notes=notes, title='Agentic Complex 0.3', publish=True)
            last = run.call_args_list[-1]
            self.assertEqual(last.args[0], ['gh', 'release', 'edit', 'v' + VERSION, '--repo', 'example/test-releases', '--draft=false',
                                            '--title', 'Agentic Complex 0.3', '--notes-file', str(notes), '--prerelease=false'])
            self.assertEqual((last.kwargs['env']['GH_TOKEN'], last.kwargs['check']), ('secret-token', True))
            self.assertEqual([c.args[0][:3] for c in run.call_args_list].count(['gh', 'release', 'edit']), 1)
            beta = self.releases(tmp, 'osx-arm64-beta')
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                publish_github.publish(VERSION, [beta], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run,
                                       publish=True)
            self.assertEqual(run.call_args_list[-1].args[0][-2:], ['--draft=false', '--prerelease=true'])

    def test_a_publish_without_releases_uploads_no_feed_and_keeps_the_draft_s_prerelease_flag(self):
        run = mock.Mock(return_value=subprocess.CompletedProcess([], 0))
        with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
            publish_github.publish(VERSION, [], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run,
                                   title='Agentic Complex 0.3', publish=True)
        self.assertFalse([c for c in run.call_args_list if c.args[0][:2] == ['/tools/vpk', 'upload']])
        self.assertEqual(run.call_args_list[-1].args[0], ['gh', 'release', 'edit', 'v' + VERSION, '--repo', 'example/test-releases',
                                                          '--draft=false', '--title', 'Agentic Complex 0.3'])

    def test_the_previous_full_package_is_downloaded_from_the_same_repository_and_channel(self):
        releases = Path('/out/releases')
        # A beta release is a prerelease, which vpk download skips without --pre.
        beta = publish_github.download_command('win-x64-beta', releases)
        self.assertEqual(beta[beta.index('--outputDir') + 2:], ['--pre', '--skip-updates', '--legacyConsole'])

    def test_downloading_the_previous_package_runs_without_the_token_and_a_failure_only_prints_why(self):
        run = mock.Mock(return_value=subprocess.CompletedProcess([], 0))
        with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}), mock.patch.object(subprocess, 'run', run):
            publish_github.download_previous(['/tools/vpk'], 'osx-arm64-stable', Path('/out/releases'), {'DOTNET_ROOT': '/sdk'})
        call = run.call_args
        self.assertEqual(call.args[0], ['/tools/vpk', *publish_github.download_command('osx-arm64-stable', Path('/out/releases'))])
        # With a token GitHub lists drafts too, and a draft is no version a user has.
        self.assertNotIn('VPK_TOKEN', call.kwargs['env'])
        self.assertEqual((call.kwargs['env']['DOTNET_ROOT'], call.kwargs['check']), ('/sdk', True))
        for error in (subprocess.CalledProcessError(1, ['vpk']), FileNotFoundError('vpk'), subprocess.TimeoutExpired(['vpk'], 1800)):
            stderr = io.StringIO()
            with mock.patch.object(subprocess, 'run', side_effect=error), mock.patch('sys.stderr', stderr):
                publish_github.download_previous(['/tools/vpk'], 'win-x64-stable', Path('/out/releases'))
            self.assertEqual(len(stderr.getvalue().splitlines()), 1, stderr.getvalue())
            self.assertIn('without a delta', stderr.getvalue())

    def test_the_dmg_joins_the_same_release_after_the_feeds_with_the_same_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            mac = self.releases(tmp, 'osx-arm64-stable')
            run = mock.Mock(return_value=subprocess.CompletedProcess([], 0))
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                publish_github.publish(VERSION, [mac], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run,
                                       dmg=Path(tmp) / 'Agentic Complex.dmg')
            last = run.call_args_list[-1]
            self.assertEqual(last.args[0][3:5], ['v' + VERSION, str(Path(tmp) / 'Agentic Complex.dmg')])
            self.assertEqual(last.kwargs['env']['GH_TOKEN'], 'secret-token')

    def test_the_component_index_a_packaged_app_fetches_joins_the_release_with_the_same_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            mac = self.releases(tmp, 'osx-arm64-stable')
            uploaded = {}

            def run(command, **kwargs):
                if command[:3] == ['gh', 'release', 'upload']:
                    uploaded[Path(command[4]).name] = (json.loads(Path(command[4]).read_text(encoding='utf-8')), command, kwargs)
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
            (win / 'releases.win-x64-stable.json').write_text('{"Assets": [{"Version": "%s"}]}' % VERSION, encoding='utf-8')
            uploaded = {}

            def run(command, **kwargs):
                if command[:3] == ['gh', 'release', 'upload']:
                    uploaded[Path(command[4]).name] = (Path(command[4]).read_text(encoding='utf-8'), command, kwargs)
                return subprocess.CompletedProcess(command, 0)
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                for path in (win, mac):
                    publish_github.publish(VERSION, [path], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run)
            # A 开发版 updater reads releases.<arch>-beta.json across every release, prereleases too.
            text, command, kwargs = uploaded['releases.win-x64-beta.json']
            self.assertEqual(text, (win / 'releases.win-x64-stable.json').read_text(encoding='utf-8'))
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

    def test_stable_and_beta_releases_in_one_publish_upload_nothing(self):
        # One release is regular or a prerelease, and stable updaters never see a stable feed in a prerelease.
        with tempfile.TemporaryDirectory() as tmp:
            win, mac = self.releases(tmp, 'win-x64-stable'), self.releases(tmp, 'osx-arm64-beta')
            run = mock.Mock()
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 't'}), self.assertRaisesRegex(ValueError, 'stable and beta'):
                publish_github.publish(VERSION, [win, mac], vpk=Path('/tools/vpk'), run=run, publish=True)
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

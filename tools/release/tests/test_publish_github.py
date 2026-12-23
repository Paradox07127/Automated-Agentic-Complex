import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import publish_github

VERSION = '0.3.0-20261203.91503'
NOTES = '<!-- mail: 新 | New -->\n<!-- lang:zh -->\n- 一\n<!-- lang:en -->\n- One\n'


class PublishGithubTests(unittest.TestCase):
    def releases(self, root, channel, commit='c' * 40, publish=True, **receipt):
        """<root>/<channel>/releases, a release.py or package_windows.py output's, beside its receipt."""
        path = Path(root) / channel / 'releases'; path.mkdir(parents=True)
        (path.parent / 'release-receipt.json').write_text(json.dumps(dict(commit=commit, publish=publish, **receipt)), encoding='utf-8')
        for name in (f'releases.{channel}.json', f'assets.{channel}.json', f'AgenticComplex-{VERSION}-{channel}-full.nupkg'):
            (path / name).write_text('{}', encoding='utf-8')
        return path

    def component(self, root, id='service.mocap', platform='macos-arm64'):
        entry = Path(root) / f'{id}-{platform}.json'; entry.parent.mkdir(exist_ok=True)
        entry.write_text(json.dumps({'id': id, 'version': '1.0', 'platform': platform, 'kind': 'engine', 'title': 't', 'description': 'd',
                                     'publisher': 'p', 'bytes': 1, 'installed_bytes': 2, 'sha256': '0' * 64, 'requires': {}}), encoding='utf-8')
        return entry

    def test_each_platform_uploads_under_one_tag_into_one_merged_draft_and_not_a_prerelease(self):
        with tempfile.TemporaryDirectory() as tmp:
            win, mac = self.releases(tmp, 'win-x64-stable'), self.releases(tmp, 'osx-arm64-stable')
            run = mock.Mock(return_value=subprocess.CompletedProcess([], 0, stdout=''))
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                publish_github.publish(VERSION, [win, mac], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run)
            uploads = [call for call in run.call_args_list if call.args[0][0] == '/tools/vpk']
            self.assertEqual(len(uploads), 2)
            for call in uploads:
                self.assertIn('--merge', call.args[0])
                self.assertEqual(call.args[0][call.args[0].index('--tag') + 1], 'v' + VERSION)
            for call in run.call_args_list:
                self.assertNotIn('--pre', call.args[0])
                # Without --publish the release stays a draft: neither vpk nor gh publishes it.
                self.assertNotIn('--publish', call.args[0])
                self.assertNotEqual(call.args[0][:3], ['gh', 'release', 'edit'])
                # vpk takes the token from its environment; it is in no argument.
                self.assertFalse([part for part in call.args[0] if 'secret-token' in part])

    def test_publish_makes_the_draft_public_last_with_its_title_notes_and_the_channel_s_prerelease_flag(self):
        with tempfile.TemporaryDirectory() as tmp:
            win = self.releases(tmp, 'win-x64-stable'); notes = Path(tmp) / 'notes.md'; notes.write_text(NOTES, encoding='utf-8')
            (Path(tmp) / 'Agentic Complex.dmg').write_bytes(b'dmg')
            run = mock.Mock(return_value=subprocess.CompletedProcess([], 0, stdout=''))
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                publish_github.publish(VERSION, [win], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run,
                                       dmg=Path(tmp) / 'Agentic Complex.dmg', notes=notes, title='Agentic Complex 0.3', publish=True)
            last = run.call_args_list[-1]
            self.assertEqual(last.args[0][:4], ['gh', 'release', 'edit', 'v' + VERSION])
            self.assertLess({'--draft=false', '--prerelease=false'}, set(last.args[0]))
            beta = self.releases(tmp, 'osx-arm64-beta')
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                publish_github.publish(VERSION, [beta], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run,
                                       notes=notes, publish=True)
            self.assertLess({'--draft=false', '--prerelease=true'}, set(run.call_args_list[-1].args[0]))

    def test_the_catalog_lists_the_components_of_every_run_of_a_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            assets = {}

            def run(command, **kwargs):
                if command[:3] == ['gh', 'release', 'upload']: assets[Path(command[4]).name] = Path(command[4]).read_bytes()
                if command[:3] == ['gh', 'release', 'download']:
                    name = command[command.index('--pattern') + 1]
                    (Path(command[command.index('--dir') + 1]) / name).write_bytes(assets[name])
                return subprocess.CompletedProcess(command, 0, stdout='\n'.join(assets))
            mac, win, none = (Path(tmp) / name for name in ('mac', 'win', 'none'))
            for output, name, platform in ((mac, 'osx-arm64-stable', 'macos-arm64'), (win, 'win-x64-stable', 'windows-x64')):
                self.releases(output, name); self.component(output / name / 'components', 'harness.pi', platform)
                (output / name / f'components/harness.pi-1.0-{platform}.tar.gz').write_bytes(b'x')
            self.releases(none, 'osx-arm64-stable')
            mocap = self.component(Path(tmp) / 'mocap'); (mocap.parent / 'service.mocap-1.0-macos-arm64.tar.gz').write_bytes(b'x')
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                for releases, components in ((mac / 'osx-arm64-stable', [mocap]), (win / 'win-x64-stable', []), (none / 'osx-arm64-stable', [])):
                    publish_github.publish(VERSION, [releases / 'releases'], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'),
                                           run=run, components=components)
                before, other = dict(assets), self.releases(tmp, 'win-x64-stable', commit='d' * 40)
                with self.assertRaisesRegex(ValueError, 'both platforms publish one commit'):
                    publish_github.publish(VERSION, [other], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run)
            self.assertEqual(assets, before)
            listed = json.loads(assets['components-index.json'])['components']
            self.assertEqual({(entry['id'], entry['platform']) for entry in listed},
                             {('harness.pi', 'macos-arm64'), ('harness.pi', 'windows-x64'), ('service.mocap', 'macos-arm64')})
            self.assertLess({Path(entry['url']).name for entry in listed}, assets.keys())

    def test_a_stable_release_also_carries_its_feed_as_the_beta_feed_and_a_beta_one_does_not(self):
        with tempfile.TemporaryDirectory() as tmp:
            win, mac = self.releases(tmp, 'win-x64-stable'), self.releases(tmp, 'osx-arm64-beta')
            (win / 'releases.win-x64-stable.json').write_text('{"Assets": [{"Version": "%s"}]}' % VERSION, encoding='utf-8')
            uploaded = {}

            def run(command, **kwargs):
                if command[:3] == ['gh', 'release', 'upload']:
                    uploaded[Path(command[4]).name] = Path(command[4]).read_text(encoding='utf-8')
                return subprocess.CompletedProcess(command, 0, stdout='')
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                for path in (win, mac):
                    publish_github.publish(VERSION, [path], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run)
            # A 开发版 updater reads releases.<arch>-beta.json across every release, prereleases too.
            self.assertEqual(uploaded['releases.win-x64-beta.json'], (win / 'releases.win-x64-stable.json').read_text(encoding='utf-8'))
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

    def test_a_missing_component_archive_or_dmg_uploads_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            mac = self.releases(tmp, 'osx-arm64-stable'); entry = self.component(tmp)
            archive = Path(tmp) / 'service.mocap-1.0-macos-arm64.tar.gz'; dmg = Path(tmp) / 'Agentic Complex.dmg'
            for present, missing in (((dmg,), archive), ((archive,), dmg)):
                for path in (archive, dmg): path.unlink(missing_ok=True)
                for path in present: path.write_bytes(b'x')
                run = mock.Mock()
                with self.subTest(missing=missing.name), mock.patch.dict('os.environ', {'VPK_TOKEN': 't'}), \
                        self.assertRaisesRegex(FileNotFoundError, missing.name):
                    publish_github.publish(VERSION, [mac], vpk=Path('/tools/vpk'), run=run, dmg=dmg, components=[entry])
                run.assert_not_called()

    def test_a_local_or_trial_package_or_packages_of_two_commits_upload_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            mac, other = self.releases(tmp, 'osx-arm64-stable'), self.releases(tmp, 'win-x64-stable', commit='d' * 40)
            local = self.releases(Path(tmp) / 'local', 'osx-arm64-stable', publish=False)
            trial = self.releases(Path(tmp) / 'trial', 'win-x64-stable', publish=False, trial=True)
            for releases, reason in (([mac, other], 'different commits'), ([local], 'is a local package'), ([mac, trial], 'is a trial package')):
                run = mock.Mock()
                with self.subTest(reason), mock.patch.dict('os.environ', {'VPK_TOKEN': 't'}), self.assertRaisesRegex(ValueError, reason):
                    publish_github.publish(VERSION, releases, vpk=Path('/tools/vpk'), run=run)
                run.assert_not_called()

    def test_stable_and_beta_releases_in_one_publish_upload_nothing(self):
        # One release is regular or a prerelease, and stable updaters never see a stable feed in a prerelease.
        with tempfile.TemporaryDirectory() as tmp:
            win, mac = self.releases(tmp, 'win-x64-stable'), self.releases(tmp, 'osx-arm64-beta')
            run = mock.Mock()
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 't'}), self.assertRaisesRegex(ValueError, 'stable and beta'):
                publish_github.publish(VERSION, [win, mac], vpk=Path('/tools/vpk'), run=run)
            run.assert_not_called()

    def test_notes_without_their_language_marks_are_not_published(self):
        with tempfile.TemporaryDirectory() as tmp:
            notes = Path(tmp) / 'notes.md'; notes.write_text(NOTES.replace('lang:en', ''), encoding='utf-8')
            run = mock.Mock()
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 't'}), self.assertRaisesRegex(ValueError, 'lang:en'):
                publish_github.publish(VERSION, [], vpk=Path('/tools/vpk'), run=run, notes=notes, publish=True)
            run.assert_not_called()


if __name__ == '__main__':
    unittest.main()

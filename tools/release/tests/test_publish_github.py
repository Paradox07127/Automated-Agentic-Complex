import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import publish_github

VERSION = '0.3.0-20261203.91503'
NOTES = '<!-- mail: 新 | New | 新 -->\n<!-- lang:zh -->\n- 一\n<!-- lang:en -->\n- One\n<!-- lang:ja\n- いち\n-->\n'


REPO = 'https://github.com/example/test-releases'
DRAFT, DOWNLOADS, INDEX, BACKUP = 'v' + VERSION, 'downloads', 'components-index.json', 'components-index.backup.json'


ACCEPTS = {'provides': {}, 'oldest': {}}


class GitHub:
    """gh and vpk over releases in memory: {tag: {asset name: bytes}}, None for an asset whose upload was cut; `uploaded` lists
    (tag, asset name) in order. `cut`: the name of the next asset whose upload stops once gh has deleted the old one."""

    def __init__(self):
        self.releases, self.uploaded, self.public, self.cut = {}, [], [], None
        self.tags, self.main, self.commits = {}, 'd' * 40, {'c' * 40, 'd' * 40}
        self.beta, self.previous, self.body, self.labels = False, '', None, {}

    def index(self):
        return json.loads(self.releases[DOWNLOADS][INDEX])['components']

    def __call__(self, command, **kwargs):
        command = [str(part) for part in command]
        if command[0] != 'gh':
            tag = command[command.index('--tag') + 1]
            if tag not in self.releases: self.beta = '--pre' in command
            for path in Path(command[command.index('--outputDir') + 1]).iterdir(): self.add(tag, path)
            return subprocess.CompletedProcess(command, 0)
        if command[1:4] == ['api', '-X', 'PATCH']:
            tag, old = command[4].split('|')
            fields = dict(part.split('=', 1) for part in command if '=' in part)
            self.releases[tag][fields['name']] = self.releases[tag].pop(old); self.labels[fields['name']] = fields['label']
            return subprocess.CompletedProcess(command, 0)
        if command[1] == 'api':
            route = command[2].removeprefix('repos/example/test-releases/')
            if route.startswith('git/matching-refs/tags/'):
                prefix = route.rsplit('/', 1)[1]
                answer = '\n'.join('refs/tags/' + tag for tag in self.tags if tag.startswith(prefix))
            elif route.startswith('commits/'):
                ref = route.removeprefix('commits/')
                answer = self.tags[ref[5:]] if ref.startswith('tags/') else ref
                if answer not in self.commits: return subprocess.CompletedProcess(command, 1, stderr='commit not found')
            elif route.startswith('releases?'): answer = self.previous
            else: raise AssertionError(route)
            return subprocess.CompletedProcess(command, 0, stdout=answer)
        verb, tag = command[2:4]
        if verb == 'create':
            if tag in self.releases: raise subprocess.CalledProcessError(1, command)
            self.releases[tag] = {}
        elif verb == 'edit' and '--draft=false' in command:
            self.tags.setdefault(tag, command[command.index('--target') + 1] if '--target' in command else self.main)
            for field in command:
                if field.startswith('--prerelease='): self.beta = field.endswith('=true')
            self.body = command[command.index('--notes') + 1]
            self.public.append(tag)
        elif tag not in self.releases:
            return subprocess.CompletedProcess(command, 1, stdout='', stderr='release not found')
        elif verb == 'upload':
            path = Path(command[4])
            if path.name in self.releases[tag] and '--clobber' not in command: raise subprocess.CalledProcessError(1, command)
            if path.name == self.cut:
                self.cut = None; self.releases[tag].pop(path.name, None)
                raise subprocess.CalledProcessError(1, command)
            self.add(tag, path)
        elif verb == 'download':
            name = command[command.index('--pattern') + 1]
            (Path(command[command.index('--dir') + 1]) / name).write_bytes(self.releases[tag][name])
        elif verb == 'delete-asset': self.releases[tag].pop(command[4])
        address = any('apiUrl' in part for part in command)
        return subprocess.CompletedProcess(command, 0, stderr='', stdout='\n'.join(
            f"{f'{tag}|{name}' if address else 'starter' if data is None else 'uploaded'} {name}" for name, data in self.releases[tag].items()))

    def add(self, tag, path):
        self.releases.setdefault(tag, {})[path.name] = path.read_bytes()
        self.uploaded.append((tag, path.name))


class PublishGithubTests(unittest.TestCase):
    def setUp(self):
        # d…: a commit that has another id in the public repository.
        self.enterContext(mock.patch.object(publish_github, 'public_commit', lambda commit: 'c' * 40 if commit == 'd' * 40 else commit))
        self.unpassed = []
        self.enterContext(mock.patch.object(publish_github.release, 'unpassed', lambda root, commit: self.unpassed))

    def releases(self, root, channel, commit='c' * 40, publish=True, accepts=None, **receipt):
        """<root>/<channel>/releases, a release.py or package_windows.py output's, beside its receipt."""
        path = Path(root) / channel / 'releases'; path.mkdir(parents=True)
        (path.parent / 'release-receipt.json').write_text(json.dumps(dict(commit=commit, publish=publish, accepts=accepts or ACCEPTS, **receipt)), encoding='utf-8')
        # The DMG, which --dmg names, stands among them.
        installers = ('Agentic.Complex.dmg',) if channel.startswith('osx') else (f'AgenticComplex-{channel}-Setup.exe',)
        for name in (f'releases.{channel}.json', f'AgenticComplex-{VERSION}-{channel}-full.nupkg', f'AgenticComplex-{channel}-Portable.zip', *installers):
            (path / name).write_text('{}', encoding='utf-8')
        return path

    def component(self, root, id='service.mocap', platform='macos-arm64', version='1.0', requires=None, archive=b'x'):
        """An entry file under root with its archive, or without one."""
        entry = Path(root) / f'{id}-{platform}.json'; entry.parent.mkdir(exist_ok=True)
        entry.write_text(json.dumps({'id': id, 'version': version, 'platform': platform, 'kind': 'engine', 'title': 't', 'description': 'd',
                                     'publisher': 'p', 'bytes': len(archive or b''), 'installed_bytes': 2, 'requires': requires or {},
                                     'sha256': hashlib.sha256(archive or b'').hexdigest()}), encoding='utf-8')
        if archive is not None: (entry.parent / f'{id}-{version}-{platform}.tar.gz').write_bytes(archive)
        return entry

    def downloads(self, releases, platform, **more):
        """The components an app does not carry, beside its releases directory."""
        for id in publish_github.build_components.DOWNLOADS: self.component(releases.parent / 'components', id, platform, **more)

    def offered(self, releases, platform):
        self.downloads(releases, platform)
        for id in ('service.mocap', 'service.motion'): self.component(releases.parent / 'components', id, platform)

    def publish(self, github, releases, downloads=True, **more):
        with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
            publish_github.publish(VERSION, releases, repo=REPO, vpk=Path('/tools/vpk'), run=github, downloads=downloads, **more)

    def test_each_platform_uploads_under_one_tag_into_one_merged_draft_and_not_a_prerelease(self):
        with tempfile.TemporaryDirectory() as tmp:
            win, mac = self.releases(tmp, 'win-x64-stable'), self.releases(tmp, 'osx-arm64-stable')
            run = mock.Mock(return_value=subprocess.CompletedProcess([], 0, stdout=''))
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 'secret-token'}):
                publish_github.publish(VERSION, [win, mac], repo='https://github.com/example/test-releases', vpk=Path('/tools/vpk'), run=run)
            uploads = [call for call in run.call_args_list if call.args[0][0] == str(Path('/tools/vpk'))]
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

    def test_publishing_uses_the_commit_in_the_draft_even_when_main_has_moved(self):
        with tempfile.TemporaryDirectory() as tmp:
            github, win = GitHub(), self.releases(tmp, 'win-x64-stable')
            self.offered(win, 'windows-x64')
            notes = Path(tmp) / 'notes.md'
            notes.write_text(NOTES, encoding='utf-8')
            self.publish(github, [win])
            github.tags[DRAFT + '0'] = github.main
            self.publish(github, [], notes=notes, publish=True)
            self.assertEqual((github.tags[DRAFT], github.beta), ('c' * 40, False))

            github, mac = GitHub(), self.releases(tmp, 'osx-arm64-beta')
            self.offered(mac, 'macos-arm64')
            github.tags[DRAFT] = 'c' * 40
            self.publish(github, [mac], notes=notes, publish=True)
            self.assertEqual((github.public, github.tags[DRAFT], github.beta), ([DRAFT], 'c' * 40, True))

    def test_the_tag_names_the_public_commit_of_the_one_the_app_was_built_from(self):
        with tempfile.TemporaryDirectory() as tmp:
            github, mac = GitHub(), self.releases(tmp, 'osx-arm64-beta', commit='d' * 40)
            self.offered(mac, 'macos-arm64')
            notes = Path(tmp) / 'notes.md'
            notes.write_text(NOTES, encoding='utf-8')
            self.publish(github, [mac], notes=notes, publish=True)
            self.assertEqual((github.public, github.tags[DRAFT]), ([DRAFT], 'c' * 40))

    def test_publishing_refuses_a_wrong_tag_missing_source_or_mixed_draft_before_upload(self):
        with tempfile.TemporaryDirectory() as tmp:
            github, mac = GitHub(), self.releases(tmp, 'osx-arm64-beta')
            self.offered(mac, 'macos-arm64')
            notes = Path(tmp) / 'notes.md'
            notes.write_text(NOTES, encoding='utf-8')
            win = self.releases(tmp, 'win-x64-beta')
            self.offered(win, 'windows-x64')
            self.publish(github, [mac, win])
            dmg = Path(tmp) / 'Test.dmg'
            dmg.write_bytes(b'dmg')
            github.uploaded.clear()
            for mismatch in ('old tag', 'missing commit', 'mixed commits'):
                if mismatch == 'old tag': github.tags[DRAFT] = github.main
                elif mismatch == 'missing commit': github.commits.clear()
                else:
                    github.releases[DRAFT]['app-windows-x64.json'] = json.dumps(dict(commit=github.main, accepts=ACCEPTS)).encode()
                with self.subTest(mismatch), self.assertRaisesRegex(ValueError, 'resolves|not found|different commits'):
                    self.publish(github, [], notes=notes, publish=True, dmg=dmg)
                github.tags.clear()
                github.commits.add('c' * 40)
            self.assertEqual((github.public, github.uploaded), ([], []))

    def test_a_draft_makes_no_component_public_unless_asked(self):
        with tempfile.TemporaryDirectory() as tmp:
            github, mac = GitHub(), self.releases(tmp, 'osx-arm64-stable')
            self.downloads(mac, 'macos-arm64')
            self.publish(github, [mac], downloads=False)
            self.assertNotIn(DOWNLOADS, github.releases)
            self.publish(github, [mac])
            self.assertIn(DOWNLOADS, github.releases)

    def test_each_run_adds_its_new_components_to_the_one_downloads_release_the_index_last(self):
        with tempfile.TemporaryDirectory() as tmp:
            github, mac, win = GitHub(), self.releases(tmp, 'osx-arm64-stable'), self.releases(tmp, 'win-x64-stable')
            self.downloads(mac, 'macos-arm64'); self.downloads(win, 'windows-x64')
            self.publish(github, [mac], components=[self.component(Path(tmp) / 'mocap')])
            self.publish(github, [win])
            for name in ('app-macos-arm64.json', 'app-windows-x64.json'):
                self.assertEqual(json.loads(github.releases[DRAFT][name]), {'commit': 'c' * 40, 'accepts': ACCEPTS})
            self.assertNotIn(INDEX, github.releases[DRAFT])
            there = [name for tag, name in github.uploaded if tag == DOWNLOADS]
            self.assertEqual([there.index(BACKUP), there[-2:], len(there)], [3, [BACKUP, INDEX], 9])
            self.assertEqual({entry['url'] for entry in github.index()},
                             {f'{REPO}/releases/download/downloads/{name}' for name in there if name.endswith('.gz')})
            self.assertEqual(github.releases[DOWNLOADS][BACKUP], github.releases[DOWNLOADS][INDEX])

            # The next version of the app: one component changed, the other was only built again.
            github.releases.pop(DRAFT); github.uploaded.clear()
            self.downloads(win, 'windows-x64', archive=b'built again')
            self.component(win.parent / 'components', 'voice.gsv', 'windows-x64', '1.1')
            self.publish(github, [win])
            self.assertEqual([name for tag, name in github.uploaded if tag == DOWNLOADS], ['voice.gsv-1.1-windows-x64.tar.gz', BACKUP, INDEX])
            self.assertEqual([(entry['id'], entry['version']) for entry in github.index() if entry['platform'] == 'windows-x64'],
                             [('props.cardtable', '1.0'), ('voice.gsv', '1.0'), ('voice.gsv', '1.1')])
            self.assertEqual(github.releases[DOWNLOADS]['props.cardtable-1.0-windows-x64.tar.gz'], b'x')

    def test_packages_of_another_commit_than_the_draft_s_upload_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            github, mac = GitHub(), self.releases(tmp, 'osx-arm64-stable')
            self.publish(github, [mac])
            # The same platform too: its DMG in the draft would stay that of the first commit.
            before, root = len(github.uploaded), Path(tmp) / 'other'
            for channel in ('win-x64-stable', 'osx-arm64-stable'):
                other = self.releases(root, channel, commit='d' * 40)
                with self.subTest(channel), self.assertRaisesRegex(ValueError, 'different commits'): self.publish(github, [other])
                self.assertEqual(len(github.uploaded), before)

    def test_a_run_stopped_while_it_replaced_the_index_loses_no_entry(self):
        with tempfile.TemporaryDirectory() as tmp:
            for cut in (INDEX, BACKUP):
                with self.subTest(cut=cut):
                    github, mac, win = GitHub(), self.component(tmp), self.component(tmp, platform='windows-x64')
                    self.publish(github, [], components=[mac])
                    github.cut = cut
                    with self.assertRaises(subprocess.CalledProcessError): self.publish(github, [], components=[win])
                    self.assertNotIn(cut, github.releases[DOWNLOADS])
                    github.uploaded.clear()
                    self.publish(github, [], components=[win])
                    self.assertEqual([entry['platform'] for entry in github.index()], ['macos-arm64', 'windows-x64'])
                    self.assertNotIn('service.mocap-1.0-windows-x64.tar.gz', [name for _, name in github.uploaded])

    def test_what_another_run_listed_meanwhile_stays_in_the_index(self):
        with tempfile.TemporaryDirectory() as tmp:
            github, mac, win = GitHub(), self.component(tmp), self.component(tmp, platform='windows-x64')

            def during(step):
                waiting = [mac]

                def run(command, **kwargs):
                    if waiting and step(command): self.publish(github, [], components=[waiting.pop()])
                    return github(command, **kwargs)
                return run
            # While the packages of this one go up, also when that one made the release.
            for step in (lambda c: c[2] == 'upload', lambda c: Path(c[0]).name == 'vpk'):
                github.releases.clear(); github.uploaded.clear()
                run = during(step)
                self.publish(run, [self.releases(tempfile.mkdtemp(dir=tmp), 'win-x64-stable')], components=[win])
                self.assertEqual([entry['platform'] for entry in github.index()], ['macos-arm64', 'windows-x64'])

    def test_packages_without_a_list_are_refused_until_a_person_says_there_never_was_one(self):
        with tempfile.TemporaryDirectory() as tmp:
            github, entry, archive = GitHub(), self.component(tmp), 'service.mocap-1.0-macos-arm64.tar.gz'
            github.releases[DOWNLOADS] = {archive: b'x'}
            with self.assertRaisesRegex(ValueError, '--new-list'): self.publish(github, [], components=[entry])
            self.assertEqual(github.uploaded, [])
            self.publish(github, [], components=[entry], new_list=True)
            self.assertEqual(github.uploaded, [(DOWNLOADS, BACKUP), (DOWNLOADS, INDEX)])

    def test_a_package_of_a_stopped_run_is_listed_as_it_is_and_one_with_other_bytes_is_never_replaced(self):
        with tempfile.TemporaryDirectory() as tmp:
            github, archive = GitHub(), 'service.mocap-1.0-windows-x64.tar.gz'
            self.publish(github, [], components=[self.component(tmp)])
            entry = self.component(tmp, platform='windows-x64')
            github.releases[DOWNLOADS][archive] = b'other'; github.uploaded.clear()
            with self.assertRaisesRegex(ValueError, 'raise the version'): self.publish(github, [], components=[entry])
            self.assertEqual((github.uploaded, github.releases[DOWNLOADS][archive]), ([], b'other'))
            # One whose upload was cut is no package yet.
            github.releases[DOWNLOADS][archive] = None
            self.publish(github, [], components=[entry])
            self.assertEqual([name for _, name in github.uploaded], [archive, BACKUP, INDEX])

    def test_an_archive_that_is_not_the_one_its_entry_describes_uploads_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            entry, run = self.component(tmp), mock.Mock()
            for data in (b'', b'y'):
                (Path(tmp) / 'service.mocap-1.0-macos-arm64.tar.gz').write_bytes(data)
                with self.subTest(data), self.assertRaisesRegex(ValueError, 'nothing was uploaded'): self.publish(run, [], components=[entry])
            run.assert_not_called()

    def test_an_entry_with_files_beside_its_archive_is_checked_by_the_archive(self):
        with tempfile.TemporaryDirectory() as tmp:
            github, entry = GitHub(), self.component(tmp, id='service.motion')
            entry.write_text(json.dumps({**json.loads(entry.read_bytes()), 'bytes': 6, 'archive_bytes': 1, 'files': [
                {'name': 'models/a', 'url': 'https://huggingface.co/a', 'sha256': '0' * 64, 'bytes': 5}]}), encoding='utf-8')
            self.publish(github, [], components=[entry])
            self.assertIn('service.motion-1.0-macos-arm64.tar.gz', github.releases['downloads'])

    def test_a_published_version_that_now_requires_something_else_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            github = GitHub()
            self.publish(github, [], components=[self.component(tmp, requires={'runtime.python': '3.12'})])
            github.uploaded.clear()
            with self.assertRaisesRegex(ValueError, 'raise its version'):
                self.publish(github, [], components=[self.component(tmp, requires={'runtime.python': '3.13'})])
            self.assertEqual(github.uploaded, [])

    def test_an_app_whose_downloads_are_missing_for_a_platform_it_ships_is_not_published(self):
        with tempfile.TemporaryDirectory() as tmp:
            github, mac, win = GitHub(), self.releases(tmp, 'osx-arm64-stable'), self.releases(tmp, 'win-x64-stable', accepts={'provides': {'table': '2'}, 'oldest': {'voice.gsv': '1.0'}})
            notes = Path(tmp) / 'notes.md'; notes.write_text(NOTES, encoding='utf-8')
            self.offered(mac, 'macos-arm64'); self.component(win.parent / 'components', 'voice.gsv', 'windows-x64', '0.9')
            for path in (mac, win): self.publish(github, [path])
            def table(version): return self.component(Path(tmp) / f'table {version}', 'props.cardtable', 'windows-x64', version, requires={'table': version})
            engine, mocap, motion = (self.component(Path(tmp) / f'late {id}', id, 'windows-x64', '1.0') for id in ('voice.gsv', 'service.mocap', 'service.motion'))
            # Nothing there or one that only an older app can run; and an engine older than the app runs with.
            for components, missing in (([engine, mocap, motion], 'props.cardtable'), ([engine, mocap, motion, table('1')], 'props.cardtable'), ([mocap, motion, table('2')], 'voice.gsv'),
                                        ([engine, motion, table('2')], 'service.mocap'), ([engine, mocap, table('2')], 'service.motion')):
                with self.assertRaisesRegex(ValueError, f'the app would find no {missing} for windows-x64 that it can run'):
                    self.publish(github, [], components=components, notes=notes, publish=True)
            self.assertEqual(github.public, [])
            self.publish(github, [], components=[engine, mocap, motion, table('2')])
            # A listed one whose archive is gone is none either.
            archive = github.releases[DOWNLOADS].pop('service.mocap-1.0-windows-x64.tar.gz')
            with self.assertRaisesRegex(ValueError, 'no service.mocap for windows-x64'): self.publish(github, [], notes=notes, publish=True)
            self.assertEqual(github.public, [])
            github.releases[DOWNLOADS]['service.mocap-1.0-windows-x64.tar.gz'] = archive
            self.publish(github, [], notes=notes, publish=True)
            self.assertEqual(github.public, [DRAFT])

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
            mac = self.releases(tmp, 'osx-arm64-stable'); entry = self.component(tmp, archive=None)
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
            old = self.releases(Path(tmp) / 'old', 'win-x64-stable')
            (old / f'AgenticComplex-{VERSION}-win-x64-stable-full.nupkg').rename(old / 'AgenticComplex-0.3.0-20261202.1-win-x64-stable-full.nupkg')
            for releases, reason in (([mac, other], 'different commits'), ([local], 'is a local package'), ([mac, trial], 'is a trial package'),
                                     ([mac, old], f'lacks AgenticComplex-{VERSION}-win-x64-stable-full.nupkg')):
                run = mock.Mock()
                with self.subTest(reason), mock.patch.dict('os.environ', {'VPK_TOKEN': 't'}), self.assertRaisesRegex(ValueError, reason):
                    publish_github.publish(VERSION, releases, vpk=Path('/tools/vpk'), run=run)
                run.assert_not_called()

    def test_packages_of_a_commit_that_has_not_passed_the_checks_upload_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            github, self.unpassed = GitHub(), ['the Windows checks']
            with self.assertRaisesRegex(ValueError, 'has not passed the Windows checks; nothing was uploaded'):
                self.publish(github, [self.releases(tmp, 'osx-arm64-stable')], downloads=False)
            self.assertEqual(github.uploaded, [])

    def test_stable_and_beta_releases_in_one_publish_upload_nothing(self):
        # One release is regular or a prerelease, and stable updaters never see a stable feed in a prerelease.
        with tempfile.TemporaryDirectory() as tmp:
            win, mac = self.releases(tmp, 'win-x64-stable'), self.releases(tmp, 'osx-arm64-beta')
            run = mock.Mock()
            with mock.patch.dict('os.environ', {'VPK_TOKEN': 't'}), self.assertRaisesRegex(ValueError, 'stable and beta'):
                publish_github.publish(VERSION, [win, mac], vpk=Path('/tools/vpk'), run=run)
            run.assert_not_called()
            # Nor does a later run add one kind to a draft of the other.
            mac_stable = self.releases(tmp, 'osx-arm64-stable')
            for first, second in ((win, mac), (mac, win), (mac, mac_stable), (mac_stable, mac)):
                github = GitHub(); self.publish(github, [first], downloads=False); github.uploaded.clear()
                with self.subTest(f'{first.parent.name}, {second.parent.name}'), self.assertRaisesRegex(ValueError, 'stable and beta'): self.publish(github, [second], downloads=False)
                self.assertEqual(github.uploaded, [])

    def test_a_draft_is_published_only_with_every_file_its_notes_link(self):
        with tempfile.TemporaryDirectory() as tmp:
            notes = Path(tmp) / 'notes.md'; notes.write_text(NOTES, encoding='utf-8')
            github, mac = GitHub(), self.releases(tmp, 'osx-arm64-stable')
            self.offered(mac, 'macos-arm64')
            (mac / 'Agentic.Complex.dmg').unlink()
            self.publish(github, [mac])
            with self.assertRaisesRegex(ValueError, 'lacks Agentic.Complex-macOS.dmg'): self.publish(github, [], notes=notes, publish=True)
            # An asset whose upload was cut is not there.
            github.releases[DRAFT]['Agentic.Complex.dmg'] = None
            with self.assertRaisesRegex(ValueError, 'lacks Agentic.Complex-macOS.dmg'): self.publish(github, [], notes=notes, publish=True)
            self.assertEqual(github.public, [])
            dmg = Path(tmp) / 'Agentic Complex.dmg'; dmg.write_bytes(b'dmg')
            self.publish(github, [], notes=notes, publish=True, dmg=dmg)
            self.assertEqual(github.public, [DRAFT])

    def test_the_published_notes_get_the_downloads_of_their_channel_and_the_commits_since_the_last_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            notes = Path(tmp) / 'notes.md'; notes.write_text(NOTES, encoding='utf-8')
            for name, previous in (('stable', 'v0.2.0-1'), ('beta', '')):
                github = GitHub(); github.previous = previous
                mac, win = self.releases(tmp, f'osx-arm64-{name}'), self.releases(tmp, f'win-x64-{name}')
                self.offered(mac, 'macos-arm64'); self.offered(win, 'windows-x64')
                self.publish(github, [mac]); self.publish(github, [win])
                self.publish(github, [], notes=notes, publish=True)
                head, end = github.body.split(NOTES[NOTES.index('<!-- lang:zh'):])
                with self.subTest(name):
                    self.assertEqual(re.findall(rf'{REPO}/releases/download/{DRAFT}/([^)]+)', head),
                                     ['Agentic.Complex-macOS.dmg', 'Agentic.Complex-macOS.zip',
                                      'Agentic.Complex-Windows-Setup.exe', 'Agentic.Complex-Windows.zip'])
                    self.assertEqual(f'{REPO}/compare/v0.2.0-1...{DRAFT}' in end, bool(previous))

    def test_a_published_release_lists_the_installers_first_and_says_what_each_file_is(self):
        with tempfile.TemporaryDirectory() as tmp:
            notes = Path(tmp) / 'notes.md'; notes.write_text(NOTES, encoding='utf-8')
            for name in ('stable', 'beta'):
                github, dmg = GitHub(), Path(tmp) / 'Agentic.Complex.dmg'; dmg.write_bytes(b'dmg')
                mac, win = self.releases(tmp, f'osx-arm64-{name}'), self.releases(tmp, f'win-x64-{name}')
                self.offered(mac, 'macos-arm64'); self.offered(win, 'windows-x64')
                self.publish(github, [mac], dmg=dmg); self.publish(github, [win])
                before = set(github.releases[DRAFT])
                self.publish(github, [], notes=notes, publish=True)
                files = sorted(github.releases[DRAFT], key=str.lower)
                with self.subTest(name):
                    self.assertEqual(files[:4], ['Agentic.Complex-macOS.dmg', 'Agentic.Complex-macOS.zip',
                                                 'Agentic.Complex-Windows-Setup.exe', 'Agentic.Complex-Windows.zip'])
                    # The updater finds its packages and feeds by the names vpk gave them.
                    self.assertEqual(set(files[4:]), {file for file in before if file.endswith('.nupkg') or file.startswith('releases.')})
                    self.assertEqual(set(github.labels), set(files))
                    self.assertTrue(all(('Auto-update only' in github.labels[file]) == (file in files[4:]) for file in files))

    def test_notes_that_lack_a_language_show_japanese_on_github_or_run_long_are_not_published(self):
        with tempfile.TemporaryDirectory() as tmp:
            notes = Path(tmp) / 'notes.md'
            for text, reason in ((NOTES.replace('lang:en', ''), 'lang:en'), (NOTES.replace('lang:ja', 'lang:ja -->'), 'lang:ja'),
                                 (NOTES.replace('lang:ja\n', 'lang:ja\na --> b\n'), 'lang:ja'),
                                 (NOTES.replace('- One\n', '- One\n' * 21), '21 entries'), (NOTES.replace('- One\n', '1. One\n' * 21), '21 entries')):
                notes.write_text(text, encoding='utf-8')
                run = mock.Mock()
                with self.subTest(reason), mock.patch.dict('os.environ', {'VPK_TOKEN': 't'}), self.assertRaisesRegex(ValueError, reason):
                    publish_github.publish(VERSION, [], vpk=Path('/tools/vpk'), run=run, notes=notes, publish=True)
                run.assert_not_called()


if __name__ == '__main__':
    unittest.main()

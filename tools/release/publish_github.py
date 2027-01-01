#!/usr/bin/env python3
"""Publish the Velopack releases of one version to a GitHub repository, as a draft until the last step.

A release goes public in three runs:
  1. macOS:   --version V --releases <release.py output>/releases --dmg <the DMG>          (creates the draft)
  2. Windows: --version V --releases <package_windows.py output>/releases --vpk <vpk>     (joins the same draft)
  3. --version V --notes <notes.md> --title <title> --publish                             (makes it public)
Every run refuses packages whose commit has not passed the checks of release.CHECKS. The build commit must be on GitHub before --publish; land.py pushes it. The tag names its public commit (see public_commit) even if
the default branch has moved.
The notes are the mail of this version in the app: README.md has their template, and --publish refuses notes without its marks or with
too many entries. It adds the download table and the link to the commits itself, and gives the files the names and labels of shown.
Updaters do not see a draft. A beta channel's release is a prerelease, which only beta builds read; a stable release also
carries its feed as the beta channel's. The token is VPK_TOKEN, so it is not on the command line. The release-receipt.json beside
each --releases directory must be of a pack for publishing, and every run's of one commit; the draft's APP files carry it from run to run.

With --downloads a run also uploads the archives of components/ beside each --releases directory that the release DOWNLOADS_PATH names does not
list yet, and then its components-index.json, after a second copy of it. That release is public, one for every version of the app:
what a run adds there can be downloaded at once. An archive there is never replaced: a component whose content changed needs a new
version. --publish refuses an app that would find no version it can run there of a component of OFFERED, on any platform in the draft.
"""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_components
import component_index
import release
from source_fingerprint import digest
# The update repository a packaged app checks (protocol/ids.json urls.update_repo).
DEFAULT_REPO = 'https://github.com/Paradox07127/Automated-Agentic-Complex'
# The release each app downloads its components from, below the repository; its tag is the last part (protocol/ids.json urls.downloads_path).
DOWNLOADS_PATH = 'releases/download/downloads'
DOWNLOADS_TAG = DOWNLOADS_PATH.rpartition('/')[2]
# An app's mailbox shows it to beta users of the versions that take every release for one of the app.
DOWNLOADS_NOTES = '''<!-- mail: 组件下载 | Component downloads | コンポーネントのダウンロード -->
<!-- lang:zh -->
应用用到语音引擎、牌桌素材这类组件时，会自己从这里下载，不用手动下载。
<!-- lang:en -->
The app downloads components such as the voice engine and the card table art from here when it needs them. There is nothing to download by hand.
<!-- lang:ja -->
音声エンジンやカードテーブル素材などのコンポーネントは、必要になったときにアプリがここから自動でダウンロードします。手動でのダウンロードは不要です。
'''
# The downloads release's second copy of its index, uploaded before it: gh deletes an asset before it uploads the new one, and a
# run that stops between the two leaves this one.
BACKUP = 'components-index.backup.json'
# The states of an asset whose upload was cut.
UNFINISHED = ('starter', 'open')
# The draft's asset for each platform with these fields of the release receipt of its app.
APP = 'app-{}.json'
APP_FIELDS = ('commit', 'accepts')
# The component platform of an update channel, by its name before -stable or -beta.
PLATFORMS = {'osx-arm64': 'macos-arm64', 'win-x64': 'windows-x64'}


def channel(releases):
    feeds = sorted(path.name[len('releases.'):-len('.json')] for path in Path(releases).glob('releases.*.json'))
    if len(feeds) != 1: raise ValueError(f'not one releases.<channel>.json in {releases}: {feeds}')
    return feeds[0]


def platform_of(name):
    """The component platform of the update channel name."""
    return PLATFORMS[name.rpartition('-')[0]]


def build_commit(apps):
    commits = {app.get('commit') for app in apps}
    if not commits or not all(commits): raise ValueError('missing build commit in the release receipts')
    if len(commits) > 1: raise ValueError('packages of different commits in one publish: ' + ', '.join(sorted(commits)))
    return commits.pop()


def public_commit(commit):
    """The commit of the public repository for commit; a checkout with the private sources has ids of its own."""
    sync = ROOT / 'private/qa-tools/repo_sync.py'
    if not sync.is_file(): return commit
    return subprocess.run([sys.executable, '-I', str(sync), 'public-of', commit], cwd=ROOT, check=True, capture_output=True, text=True,
                          encoding='utf-8').stdout.strip()


def built_from(version, releases):
    """{platform: the APP_FIELDS} of the packages of version in these releases directories, all of one commit."""
    apps = {}
    for path in releases:
        receipt = json.loads((Path(path).parent / 'release-receipt.json').read_bytes())
        if not receipt['publish']: raise ValueError(f'{path} is a {"trial" if receipt.get("trial") else "local"} package; publish one packed for publishing')
        name = channel(path); platform = platform_of(name); package = f'AgenticComplex-{version}-{name}-full.nupkg'
        if not (Path(path) / package).is_file(): raise ValueError(f'{path} lacks {package}')
        if platform in apps: raise ValueError(f'two releases for {platform} in one publish')
        apps[platform] = {field: receipt[field] for field in APP_FIELDS}
    if apps: build_commit(apps.values())
    return apps


def upload_command(vpk, repo, version, releases):
    name = channel(releases)
    # --pre marks the draft a prerelease only when this upload creates it.
    return [str(vpk), 'upload', 'github', '--repoUrl', repo, '--outputDir', str(releases), '--channel', name,
            *(['--pre'] if name.endswith('-beta') else []), '--merge', '--releaseName', version, '--tag', 'v' + version,
            # No check for a newer vpk and no live console widgets in a log.
            '--skip-updates', '--legacyConsole']


def asset_command(repo, tag, asset, replace=True):
    return ['gh', 'release', 'upload', tag, str(asset), '--repo', repo.removeprefix('https://github.com/'), *(['--clobber'] if replace else [])]


def create_downloads_command(repo):
    """A prerelease, which stable updaters and releases/latest do not see."""
    return ['gh', 'release', 'create', DOWNLOADS_TAG, '--repo', repo.removeprefix('https://github.com/'), '--prerelease',
            '--title', 'Component downloads', '--notes', DOWNLOADS_NOTES]


def publish_command(repo, version, beta, commit, notes, title=None):
    return ['gh', 'release', 'edit', 'v' + version, '--repo', repo.removeprefix('https://github.com/'), '--draft=false', '--target', commit,
            *(['--title', title] if title else []), '--notes', notes, f'--prerelease={str(beta).lower()}']


def download_command(name, releases, repo=DEFAULT_REPO):
    """The newest full package, from which vpk pack builds the delta."""
    return ['download', 'github', '--repoUrl', repo, '--channel', name, '--outputDir', str(releases),
            *(['--pre'] if name.endswith('-beta') else []), '--skip-updates', '--legacyConsole']


def download_previous(vpk, name, releases, env=None):
    """A failure, as on a first release or offline, only costs the delta package."""
    # Without the token: GitHub then lists published releases only, not drafts.
    environment = {key: value for key, value in (os.environ | (env or {})).items() if key != 'VPK_TOKEN'}
    try: subprocess.run([*vpk, *download_command(name, releases)], env=environment, check=True, timeout=1800)
    except (OSError, subprocess.SubprocessError) as e:
        print(f'vpk download of the previous {name} release failed, packing without a delta: {e}', file=sys.stderr)


# The app cuts a mail at these (web/src/pages/inbox/notes.ts). The Japanese part is one comment, so only the app shows it.
MARKS = {'<!-- mail: … -->': r'<!--\s*mail:', '<!-- lang:zh -->': r'<!--\s*lang:zh\s*-->', '<!-- lang:en -->': r'<!--\s*lang:en\s*-->',
         '<!-- lang:ja … -->': r'(?ms)<!--\s*lang:ja\s*$(?:(?!-->).)*^-->'}
# Of one language.
MAX_ENTRIES = 20


def read_notes(notes):
    if notes is None: raise ValueError('--publish needs --notes')
    text = Path(notes).read_text(encoding='utf-8')
    missing = [mark for mark, pattern in MARKS.items() if not re.search(pattern, text)]
    if missing: raise ValueError(f"{notes} lacks {', '.join(missing)}; nothing was uploaded")
    for part in re.split(r'<!--\s*lang:', text)[1:]:
        entries = len(re.findall(r'(?m)^(?:[-*]|\d+\.)\s+\S', part))
        if entries > MAX_ENTRIES: raise ValueError(f'{notes} has {entries} entries in {part[:2]}, more than {MAX_ENTRIES}; nothing was uploaded')
    return text


# {the name vpk or release.py gave an installer: the one it is published under, and its label}. GitHub lists files by name, so these
# come before the updater's, which start with AgenticComplex-.
INSTALLERS = {r'Agentic\.Complex\.dmg': ('Agentic.Complex-macOS.dmg', 'Mac 安装版 / Mac installer'),
              r'AgenticComplex-osx-arm64-\w+-Portable\.zip': ('Agentic.Complex-macOS.zip', 'Mac 免安装版 / Mac portable'),
              r'AgenticComplex-win-x64-\w+-Setup\.exe': ('Agentic.Complex-Windows-Setup.exe', 'Windows x64 安装版 / Windows x64 installer'),
              r'AgenticComplex-win-x64-\w+-Portable\.zip': ('Agentic.Complex-Windows.zip', 'Windows x64 免安装版 / Windows x64 portable')}


def shown(name):
    """(name, label) a file of the draft is published under, None for one that stays as it is. The updater finds its files by name."""
    for pattern, installer in INSTALLERS.items():
        if re.fullmatch(pattern, name): return installer
    if found := re.fullmatch(r'AgenticComplex-.+-(osx|win)-\w+-\w+-(delta|full)\.nupkg|releases\.(osx|win)-\w+-(\w+)\.json', name):
        system = {'osx': 'Mac', 'win': 'Windows'}[found[1] or found[3]]
        return name, f"自动更新用，不用下载 / Auto-update only ({system}, {found[2] or f'{found[4]} list'})"
    return None


def release_body(text, repo, tag, platforms, previous):
    """The notes with the download table and, when there was a previous release, the commits since."""
    def link(label, file): return f'[{label}]({repo}/releases/download/{tag}/{file})'
    rows = {'macos-arm64': f"| **Mac**（Apple 芯片 / Apple silicon，macOS 15+） | {link('**DMG**', 'Agentic.Complex-macOS.dmg')} | "
                           f"{link('ZIP', 'Agentic.Complex-macOS.zip')} |",
            'windows-x64': f"| **Windows** 10/11 x64 | {link('**Setup.exe**', 'Agentic.Complex-Windows-Setup.exe')} | "
                           f"{link('ZIP', 'Agentic.Complex-Windows.zip')} |"}
    guide = f'{repo}/blob/main/docs/manual/start/install'
    table = '\n'.join(['## 下载 / Download', '', '| 你的电脑 / Your computer | 安装版 / Installer | 免安装 / Portable |', '|---|---|---|',
                       *(row for platform, row in rows.items() if platform in platforms), '',
                       f'已经装过的，在应用里点「检查更新」就行，Assets 里的其他文件不用下载。Windows 提示未知发布者时，点「更多信息 → 仍要运行」。[安装说明]({guide}.md)', '',
                       'Already installed? Use **Check for Updates** in the app; ignore the other files under Assets. '
                       f'If Windows SmartScreen warns, click **More info → Run anyway**. [Install guide]({guide}.en.md)', '', ''])
    at = re.search(r'<!--\s*lang:', text).start()
    # The second lang:en mark ends the English mail of apps that do not know the Japanese comment.
    commits = f'\n<!-- lang:en -->\n\n[全部提交 / Full list of commits]({repo}/compare/{previous}...{tag})\n' if previous else ''
    return text[:at] + table + text[at:] + commits


def archive_of(entry):
    return Path(entry).parent / component_index.archive_name(json.loads(Path(entry).read_bytes()))


def not_listed(components, listed, there, held):
    """The entry files of components that listed, the downloads release's index, lacks or whose archive is not among there, its
    assets. An archive there that is not listed is a stopped run's; held(name) is the sha256 of the one there."""
    new = []
    for entry in components:
        doc = json.loads(Path(entry).read_bytes()); name = component_index.archive_name(doc); old = listed.get(component_index.key(doc))
        if there.get(name, UNFINISHED[0]) in UNFINISHED: new.append(entry)
        elif old is None:
            if held(name) != doc['sha256']:
                raise ValueError(f'the release {DOWNLOADS_TAG} holds another {name}, which its index does not list; raise the version. Nothing was uploaded')
            new.append(entry)
        elif old['requires'] != doc['requires']:
            raise ValueError(f"{name} is published and requires {old['requires']}, this one {doc['requires']}; raise its version. Nothing was uploaded")
        else: print(f'{name} is published already and stays as it is', flush=True)
    return new


# What the app's pages offer to install.
OFFERED = (*build_components.DOWNLOADS, 'service.mocap', 'service.motion')


def check_downloads(apps, listed):
    """apps: {platform: what the app published for it says of itself, as in APP}."""
    missing = [f'{id} for {platform}' for platform, app in sorted(apps.items()) for id in OFFERED
               if not any((doc['id'], doc['platform']) == (id, platform) and not doc.get('revoked')
                          and build_components.accepted(doc, app['accepts']) for doc in listed.values())]
    if missing: raise ValueError(f"the app would find no {', no '.join(missing)} that it can run; nothing was uploaded")


def publish(version, releases, repo=DEFAULT_REPO, vpk=None, run=subprocess.run, dmg=None, notes=None, title=None, publish=False, components=(),
            new_list=False, downloads=False):
    """Uploads everything into the draft v<version>; components, and with downloads those beside releases, into the public
    downloads release; with publish, makes the draft public."""
    if not os.environ.get('VPK_TOKEN'): raise ValueError('VPK_TOKEN is not set')
    if publish: text = read_notes(notes)
    env = {}
    if releases and vpk is None:
        vpk, env = release.prepare_vpk(ROOT / '.local/cache/velopack')
    gh = os.environ | {'GH_TOKEN': os.environ['VPK_TOKEN']}
    # All built first: a directory without its feed stops the publish before any upload.
    uploads = [upload_command(vpk, repo, version, path) for path in releases]
    names = [channel(path) for path in releases]
    # A beta channel makes the whole release a prerelease, which stable updaters do not see.
    if len({name.endswith('-beta') for name in names}) > 1: raise ValueError('stable and beta releases in one publish: ' + ', '.join(names))
    apps = built_from(version, releases)
    if downloads: components = [*components, *(entry for path in releases for entry in sorted((Path(path).parent / 'components').glob('*.json')))]
    for asset in (*map(archive_of, components), *([dmg] if dmg is not None else [])):
        if not Path(asset).is_file(): raise FileNotFoundError(f'{asset} is missing; nothing was uploaded')
    for entry in components:
        archive, doc = archive_of(entry), json.loads(Path(entry).read_bytes())
        if (archive.stat().st_size, digest(archive)) != (doc.get('archive_bytes', doc['bytes']), doc['sha256']):
            raise ValueError(f'{archive} is not the file {entry} describes; nothing was uploaded')

    def gh_run(command):
        run(command, env=gh, check=True)

    def remote(route, query):
        result = run(['gh', 'api', f"repos/{repo.removeprefix('https://github.com/')}/{route}", '--jq', query],
                     env=gh, capture_output=True, text=True, encoding='utf-8')
        if result.returncode: raise ValueError(f'cannot verify {route} on GitHub: {result.stderr.strip()}')
        return result.stdout.strip()

    def assets(tag, field='state'):
        """{name: field} of what the release tag holds, None when there is no such release."""
        view = run(['gh', 'release', 'view', tag, '--repo', repo.removeprefix('https://github.com/'), '--json', 'assets',
                    '--jq', f'.assets[] | "\\(.{field}) \\(.name)"'],
                   env=gh, capture_output=True, text=True, encoding='utf-8')
        if view.returncode and 'release not found' not in view.stderr: raise ValueError(f'cannot read the release {tag}: ' + view.stderr.strip())
        return None if view.returncode else {name: value for value, _, name in (line.partition(' ') for line in view.stdout.splitlines())}

    def download(tag, name, out):
        out = tempfile.mkdtemp(dir=out)
        gh_run(['gh', 'release', 'download', tag, '--repo', repo.removeprefix('https://github.com/'), '--pattern', name, '--dir', out])
        return Path(out) / name

    def read_list(there, out, new):
        """The index of the downloads release that holds there, as component_index.read has it; new: it may have none."""
        name = next((name for name in (component_index.INDEX, BACKUP) if there.get(name, UNFINISHED[0]) not in UNFINISHED), None)
        if name is not None: return component_index.read(download(DOWNLOADS_TAG, name, out))
        if not new and any(name.endswith('.tar.gz') for name in there):
            raise ValueError(f'the release {DOWNLOADS_TAG} has packages but neither {component_index.INDEX} nor {BACKUP}, so what it listed would be lost; '
                             'its index was not written. Give --new-list only when none was ever published there')
        return {}

    tag = 'v' + version
    with tempfile.TemporaryDirectory() as out:
        # The first run creates the draft.
        draft = {name for name, state in (assets(tag) or {}).items() if state not in UNFINISHED}
        uploaded = {platform: json.loads(download(tag, APP.format(platform), out).read_bytes())
                    for platform in PLATFORMS.values() if APP.format(platform) in draft}
        published = uploaded | apps
        # By the packages: a stable app has a beta feed too.
        packages = [*draft, *(f'{name}-full.nupkg' for name in names)]
        stable = any(name.endswith('-stable-full.nupkg') for name in packages)
        if stable and any(name.endswith('-beta-full.nupkg') for name in packages): raise ValueError(f'the draft {tag} would hold stable and beta packages; nothing was uploaded')
        if publish or apps:
            commit = build_commit([*uploaded.values(), *apps.values()])
            if missing := release.unpassed(ROOT, commit):
                raise ValueError(f"{commit[:12]} has not passed {', '.join(missing)}; nothing was uploaded")
        if publish:
            commit = public_commit(commit)
            # GitHub ignores --target for an existing tag. Resolve annotated and lightweight tags to commits.
            refs = remote(f'git/matching-refs/tags/{tag}', '.[].ref').splitlines()
            ref = f'tags/{tag}' if f'refs/tags/{tag}' in refs else commit
            target = remote(f'commits/{ref}', '.sha')
            if target != commit: raise ValueError(f'GitHub resolves {ref} to {target}, but the app was built from {commit}')
        base_url, restore = f'{repo}/{DOWNLOADS_PATH}/', False
        if components or publish:
            there = assets(DOWNLOADS_TAG) or {}
            before = listed = read_list(there, out, new_list)
            # A stopped run left only the backup.
            restore = bool(before) and there.get(component_index.INDEX, UNFINISHED[0]) in UNFINISHED
            components = not_listed(components, listed, there, lambda name: digest(download(DOWNLOADS_TAG, name, out)))
            if components: listed = component_index.index(components, base_url, out, listed)
        if publish:
            for name in draft:
                if (feed := re.fullmatch(r'releases\.(.+)\.json', name)) and (platform := platform_of(feed[1])) not in published:
                    raise ValueError(f'the draft has an app for {platform} without its {APP.format(platform)}; upload its packages again')
            archives = {*(name for name, state in there.items() if state not in UNFINISHED), *(archive_of(entry).name for entry in components)}
            check_downloads(published, {key: doc for key, doc in listed.items() if component_index.archive_name(doc) in archives})
            # Beta updaters see every release, stable ones only those that are no prerelease.
            previous = remote('releases?per_page=100', '[.[] | select((.draft | not) and (.tag_name | startswith("v")) and .tag_name != "%s"%s)]'
                              ' | max_by(.published_at).tag_name // ""' % (tag, '' if not stable else ' and (.prerelease | not)'))
            body = release_body(text, repo, tag, published, previous)
            # GitHub puts a dot for a space in a name.
            files = {*draft, *(file.name for path in releases for file in Path(path).iterdir()), *([Path(dmg).name.replace(' ', '.')] if dmg else [])}
            if lacking := {*re.findall(rf'/releases/download/{tag}/([^)]+)', body)} - {(shown(name) or (name,))[0] for name in files}:
                raise ValueError(f"the draft {tag} lacks {', '.join(sorted(lacking))}, which the notes link; nothing was uploaded")
        for command in uploads: run(command, env=os.environ | env, check=True)
        for path in releases:
            name = channel(path)
            if name.endswith('-stable'):
                beta = Path(out) / f"releases.{name.removesuffix('-stable')}-beta.json"
                beta.write_bytes((Path(path) / f'releases.{name}.json').read_bytes())
                gh_run(asset_command(repo, tag, beta))
        for platform, app in apps.items():
            asset = Path(out) / APP.format(platform)
            asset.write_text(json.dumps(app, indent=2) + '\n', encoding='utf-8')
            gh_run(asset_command(repo, tag, asset))
        if components or restore:
            if assets(DOWNLOADS_TAG) is None: gh_run(create_downloads_command(repo))
            # Without --clobber, but for the rest of a cut upload: a package that is there is never replaced.
            for archive in map(archive_of, components):
                if there.get(archive.name, UNFINISHED[0]) in UNFINISHED:
                    gh_run(asset_command(repo, DOWNLOADS_TAG, archive, replace=archive.name in there))
            # The index last, so it never lists an archive that is not there, and read again: another run may have added to it meanwhile.
            component_index.index(components, base_url, out, read_list(assets(DOWNLOADS_TAG) or {}, out, new=not before))
            index = Path(out) / component_index.INDEX
            for asset in (shutil.copy(index, Path(out) / BACKUP), index): gh_run(asset_command(repo, DOWNLOADS_TAG, asset))
    if dmg is not None:
        gh_run(asset_command(repo, tag, dmg))
    if publish:
        files = assets(tag, 'apiUrl')
        for name, address in files.items():
            if as_shown := shown(name):
                gh_run(['gh', 'api', '-X', 'PATCH', address, '-f', f'name={as_shown[0]}', '-f', f'label={as_shown[1]}', '--silent'])
        gh_run(publish_command(repo, version, not stable, commit, body, title))
        # Only the runs up to here read these. Last, so a run that stops before can be repeated.
        for name in (APP.format(platform) for platform in PLATFORMS.values()):
            if name in files: gh_run(['gh', 'release', 'delete-asset', tag, name, '--repo', repo.removeprefix('https://github.com/'), '--yes'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--version', required=True, help='The version vpk packed, as in release-receipt.json or the receipt package_windows.py prints')
    parser.add_argument('--releases', type=Path, action='append', default=[],
                        help="A releases directory vpk pack wrote, uploaded into the draft; repeat for each platform's")
    parser.add_argument('--dmg', type=Path, help="release.py's DMG, uploaded to the same draft after the macOS feed")
    parser.add_argument('--component', type=Path, action='append', default=[],
                        help="A component's entry JSON, its archive beside it (build_mocap_component.py's output), to make public in the downloads release; repeat for each")
    parser.add_argument('--downloads', action='store_true',
                        help='Also make public, at once, the component archives beside each --releases; without it only --component does')
    parser.add_argument('--notes', type=Path, help='A Markdown file whose text becomes the release notes when --publish makes the release public')
    parser.add_argument('--title', help='The release title --publish sets')
    parser.add_argument('--publish', action='store_true',
                        help='Make the draft public once both platforms, the DMG and the notes are in it; without it the release stays a draft')
    parser.add_argument('--new-list', action='store_true',
                        help='Begin the index of the downloads release anew though packages are there: only when none was ever published')
    parser.add_argument('--repo', default=DEFAULT_REPO, help='The GitHub repository; a test repository for a trial publish')
    parser.add_argument('--vpk', type=Path, help="vpk at app/packaging/velopack.lock.json's version; default: release.py's on macOS")
    args = parser.parse_args()
    try: publish(args.version, args.releases, args.repo, args.vpk, dmg=args.dmg, notes=args.notes, title=args.title, publish=args.publish,
                 components=args.component, new_list=args.new_list, downloads=args.downloads)
    except (ValueError, OSError, subprocess.CalledProcessError) as e: print('publish: ' + str(e), file=sys.stderr); raise SystemExit(2)

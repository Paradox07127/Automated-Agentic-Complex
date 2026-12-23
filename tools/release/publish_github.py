#!/usr/bin/env python3
"""Publish the Velopack releases of one version to a GitHub repository, as a draft until the last step.

A release goes public in three runs:
  1. macOS:   --version V --releases <release.py output>/releases --dmg <the DMG>          (creates the draft)
  2. Windows: --version V --releases <package_windows.py output>/releases --vpk <vpk>     (joins the same draft)
  3. --version V --notes <notes.md> --title <title> --publish                             (makes it public)
The notes are the mail of this version in the app: README.md has their template, and --publish refuses notes without its marks.
Updaters do not see a draft. A beta channel's release is a prerelease, which only beta builds read; a stable release also
carries its feed as the beta channel's. The token is VPK_TOKEN, so it is not on the command line. A run also uploads the
archives of components/ beside each --releases directory and adds them to the draft's components-index.json, which also names
the commit. The release-receipt.json beside each --releases directory must be of a pack for publishing, and every run's of one commit.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
import component_index
# The update repository a packaged app checks (protocol/ids.json urls.update_repo).
DEFAULT_REPO = 'https://github.com/Paradox07127/Automated-Agentic-Complex'


def channel(releases):
    feeds = sorted(path.name[len('releases.'):-len('.json')] for path in Path(releases).glob('releases.*.json'))
    if len(feeds) != 1: raise ValueError(f'not one releases.<channel>.json in {releases}: {feeds}')
    return feeds[0]


def built_from(releases):
    """The one commit the packages of these releases directories are built from, None without any."""
    commits = set()
    for path in releases:
        receipt = json.loads((Path(path).parent / 'release-receipt.json').read_bytes())
        if not receipt['publish']: raise ValueError(f'{path} is a {"trial" if receipt.get("trial") else "local"} package; publish one packed for publishing')
        commits.add(receipt['commit'])
    if len(commits) > 1: raise ValueError('packages of different commits in one publish: ' + ', '.join(sorted(commits)))
    return commits.pop() if commits else None


def upload_command(vpk, repo, version, releases):
    name = channel(releases)
    # --pre marks the draft a prerelease only when this upload creates it.
    return [str(vpk), 'upload', 'github', '--repoUrl', repo, '--outputDir', str(releases), '--channel', name,
            *(['--pre'] if name.endswith('-beta') else []), '--merge', '--releaseName', version, '--tag', 'v' + version,
            # No check for a newer vpk and no live console widgets in a log.
            '--skip-updates', '--legacyConsole']


def asset_command(repo, version, asset):
    return ['gh', 'release', 'upload', 'v' + version, str(asset), '--repo', repo.removeprefix('https://github.com/'), '--clobber']


def publish_command(repo, version, releases, notes=None, title=None):
    """A beta channel among releases makes it a prerelease."""
    return ['gh', 'release', 'edit', 'v' + version, '--repo', repo.removeprefix('https://github.com/'), '--draft=false',
            *(['--title', title] if title else []), *(['--notes-file', str(notes)] if notes else []),
            *([f"--prerelease={str(any(channel(path).endswith('-beta') for path in releases)).lower()}"] if releases else [])]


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


# The app cuts a mail at these (web/src/pages/inbox/notes.ts).
MARKS = ('mail:', 'lang:zh', 'lang:en')


def check_notes(notes):
    if notes is None: raise ValueError('--publish needs --notes')
    text = Path(notes).read_text(encoding='utf-8')
    missing = [mark for mark in MARKS if not re.search(rf'<!--\s*{mark}', text)]
    if missing: raise ValueError(f"{notes} lacks {', '.join(f'<!-- {mark} -->' for mark in missing)}; nothing was uploaded")


def publish(version, releases, repo=DEFAULT_REPO, vpk=None, run=subprocess.run, dmg=None, notes=None, title=None, publish=False, components=()):
    """Uploads everything into the draft v<version>; with publish, makes it public."""
    if not os.environ.get('VPK_TOKEN'): raise ValueError('VPK_TOKEN is not set')
    if publish: check_notes(notes)
    env = {}
    if vpk is None:
        import release
        vpk, env = release.prepare_vpk(ROOT / '.local/cache/velopack')
    gh = os.environ | {'GH_TOKEN': os.environ['VPK_TOKEN']}
    # All built first: a directory without its feed stops the publish before any upload.
    commands = [upload_command(vpk, repo, version, path) for path in releases]
    names = [channel(path) for path in releases]
    # A beta channel makes the whole release a prerelease, which stable updaters do not see.
    if len({name.endswith('-beta') for name in names}) > 1: raise ValueError('stable and beta releases in one publish: ' + ', '.join(names))
    commit = built_from(releases)
    components = [*components, *(entry for path in releases for entry in sorted((Path(path).parent / 'components').glob('*.json')))]
    archives = [Path(entry).parent / component_index.archive_name(json.loads(Path(entry).read_bytes())) for entry in components]
    for asset in (*archives, *([dmg] if dmg is not None else [])):
        if not Path(asset).is_file(): raise FileNotFoundError(f'{asset} is missing; nothing was uploaded')

    def gh_run(command):
        commands.append(command)
        run(command, env=gh, check=True)

    uploads = list(commands)
    with tempfile.TemporaryDirectory() as out:
        if components or commit:
            draft = ['v' + version, '--repo', repo.removeprefix('https://github.com/')]
            view = run(['gh', 'release', 'view', *draft, '--json', 'assets', '--jq', '.assets[].name'], env=gh,
                       capture_output=True, text=True, encoding='utf-8')
            # The first run creates the draft.
            if view.returncode and 'release not found' not in view.stderr: raise ValueError('cannot read the draft: ' + view.stderr.strip())
            if component_index.INDEX in view.stdout.split():
                gh_run(['gh', 'release', 'download', *draft, '--pattern', component_index.INDEX, '--dir', out])
            # Refuses packages of another commit than the draft's, before any upload.
            component_index.index(components, f'{repo}/releases/download/v{version}/', out, commit)
        for command in uploads: run(command, env=os.environ | env, check=True)
        for path in releases:
            name = channel(path)
            if name.endswith('-stable'):
                beta = Path(out) / f"releases.{name.removesuffix('-stable')}-beta.json"
                beta.write_bytes((Path(path) / f'releases.{name}.json').read_bytes())
                gh_run(asset_command(repo, version, beta))
        if components or commit:
            for asset in (*archives, Path(out) / component_index.INDEX): gh_run(asset_command(repo, version, asset))
    if dmg is not None:
        gh_run(asset_command(repo, version, dmg))
    if publish:
        gh_run(publish_command(repo, version, releases, notes, title))
    return commands


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--version', required=True, help='The version vpk packed, as in release-receipt.json or the receipt package_windows.py prints')
    parser.add_argument('--releases', type=Path, action='append', default=[],
                        help="A releases directory vpk pack wrote, uploaded into the draft; repeat for each platform's")
    parser.add_argument('--dmg', type=Path, help="release.py's DMG, uploaded to the same draft after the macOS feed")
    parser.add_argument('--component', type=Path, action='append', default=[],
                        help="A component's entry JSON, its archive beside it (build_mocap_component.py's output), besides those of --releases; repeat for each")
    parser.add_argument('--notes', type=Path, help='A Markdown file whose text becomes the release notes when --publish makes the release public')
    parser.add_argument('--title', help='The release title --publish sets')
    parser.add_argument('--publish', action='store_true',
                        help='Make the draft public once both platforms, the DMG and the notes are in it; without it the release stays a draft')
    parser.add_argument('--repo', default=DEFAULT_REPO, help='The GitHub repository; a test repository for a trial publish')
    parser.add_argument('--vpk', type=Path, help="vpk at app/packaging/velopack.lock.json's version; default: release.py's on macOS")
    args = parser.parse_args()
    try: publish(args.version, args.releases, args.repo, args.vpk, dmg=args.dmg, notes=args.notes, title=args.title, publish=args.publish,
                 components=args.component)
    except (ValueError, OSError, subprocess.CalledProcessError) as e: print('publish: ' + str(e), file=sys.stderr); raise SystemExit(2)

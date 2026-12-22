#!/usr/bin/env python3
"""Publish the Velopack releases of one version to a GitHub repository with `vpk upload github`, as a draft until the last step.

Takes the releases directories vpk pack wrote (release.py's <output>/releases on macOS, package_windows.py's on Windows) and
uploads each under the tag v<version> into a draft release; --merge lets the second platform join the draft the first one made.
A release goes public in three runs:
  1. macOS:   --version V --releases <release.py output>/releases --dmg <the DMG>          (creates the draft)
  2. Windows: --version V --releases <package_windows.py output>/releases --vpk <vpk>     (joins the same draft)
  3. --version V --notes <notes.md> --title <title> --publish                             (makes it public)
--publish runs `gh release edit --draft=false` after any uploads of its own run; without it the release stays a draft, which
updaters do not see. A stable channel's release is a regular release, a beta channel's a prerelease, which only a beta build's
updater reads; a regular release also carries its feed as the beta channel's, so a beta build is offered it too. vpk reads the
token from VPK_TOKEN, so it is not on the command line. vpk upload uploads only the assets vpk pack listed, the delta package
among them; --dmg adds the macOS DMG to the same release with gh, which takes the same token as GH_TOKEN, and so does
components-index.json, the component catalog a packaged app fetches from the latest release, with the archives --component
names. Only a run with --component uploads the catalog, and it lists only that run's components, so that one run names every
platform's component the app is to offer.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
import component_index
# The update repository a packaged app checks (protocol/ids.json urls.update_repo).
DEFAULT_REPO = 'https://github.com/Paradox07127/Automated-Agentic-Complex'


def channel(releases):
    """The channel vpk pack wrote releases for, from its releases.<channel>.json."""
    feeds = sorted(path.name[len('releases.'):-len('.json')] for path in Path(releases).glob('releases.*.json'))
    if len(feeds) != 1: raise ValueError(f'not one releases.<channel>.json in {releases}: {feeds}')
    return feeds[0]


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
    """gh's edit that makes the draft v<version> public; with releases, a beta channel among them makes it a prerelease."""
    return ['gh', 'release', 'edit', 'v' + version, '--repo', repo.removeprefix('https://github.com/'), '--draft=false',
            *(['--title', title] if title else []), *(['--notes-file', str(notes)] if notes else []),
            *([f"--prerelease={str(any(channel(path).endswith('-beta') for path in releases)).lower()}"] if releases else [])]


def download_command(name, releases, repo=DEFAULT_REPO):
    """vpk's arguments that fetch the newest full package of channel name from repo's releases into releases, where vpk pack
    finds it and builds the delta from it to the version it packs."""
    return ['download', 'github', '--repoUrl', repo, '--channel', name, '--outputDir', str(releases),
            *(['--pre'] if name.endswith('-beta') else []), '--skip-updates', '--legacyConsole']


def download_previous(vpk, name, releases, env=None):
    """Run vpk (its command as a list) download before vpk pack; a failure, as on a first release or offline, prints why
    and vpk pack makes the full package only."""
    # Without the token: GitHub then lists published releases only, not drafts.
    environment = {key: value for key, value in (os.environ | (env or {})).items() if key != 'VPK_TOKEN'}
    try: subprocess.run([*vpk, *download_command(name, releases)], env=environment, check=True, timeout=1800)
    except (OSError, subprocess.SubprocessError) as e:
        print(f'vpk download of the previous {name} release failed, packing without a delta: {e}', file=sys.stderr)


def publish(version, releases, repo=DEFAULT_REPO, vpk=None, run=subprocess.run, dmg=None, notes=None, title=None, publish=False, components=()):
    """Upload each releases directory in turn into the draft v<version>, then the components (their entry files, each beside its
    archive) with their index, and the DMG; with publish, make the draft public with its title and notes. vpk defaults to the
    one release.prepare_vpk installs on macOS."""
    if not os.environ.get('VPK_TOKEN'): raise ValueError('VPK_TOKEN is not set')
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
    archives = [Path(entry).parent / component_index.archive_name(json.loads(Path(entry).read_bytes())) for entry in components]
    for asset in (*archives, *([dmg] if dmg is not None else [])):
        if not Path(asset).is_file(): raise FileNotFoundError(f'{asset} is missing; nothing was uploaded')
    with tempfile.TemporaryDirectory() as out:
        component_index.index(components, f'{repo}/releases/download/v{version}/', out)
        for command in commands: run(command, env=os.environ | env, check=True)
        for path in releases:
            name = channel(path)
            if name.endswith('-stable'):
                beta = Path(out) / f"releases.{name.removesuffix('-stable')}-beta.json"
                beta.write_bytes((Path(path) / f'releases.{name}.json').read_bytes())
                commands.append(asset_command(repo, version, beta))
                run(commands[-1], env=gh, check=True)
        for asset in (*archives, *([Path(out) / component_index.INDEX] if components else [])):
            commands.append(asset_command(repo, version, asset))
            run(commands[-1], env=gh, check=True)
    if dmg is not None:
        commands.append(asset_command(repo, version, dmg))
        run(commands[-1], env=gh, check=True)
    if publish:
        commands.append(publish_command(repo, version, releases, notes, title))
        run(commands[-1], env=gh, check=True)
    return commands


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--version', required=True, help='The version vpk packed, as in release-receipt.json or the receipt package_windows.py prints')
    parser.add_argument('--releases', type=Path, action='append', default=[],
                        help="A releases directory vpk pack wrote, uploaded into the draft; repeat for each platform's")
    parser.add_argument('--dmg', type=Path, help="release.py's DMG, uploaded to the same draft after the macOS feed")
    parser.add_argument('--component', type=Path, action='append', default=[],
                        help="A component's entry JSON, its archive beside it (build_mocap_component.py's output); repeat for each platform's")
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

#!/usr/bin/env python3
"""Publish the Velopack releases of one version to a GitHub repository with `vpk upload github`.

Takes the releases directories vpk pack wrote (release.py's <output>/releases on macOS, package_windows.py's on Windows) and
uploads each under the tag v<version>; --merge lets the second platform join the release the first one made. A stable channel's
release is a regular release, a beta channel's a prerelease, which only a beta build's updater reads; a regular release also
carries its feed as the beta channel's, so a beta build is offered it too. vpk reads the token from
VPK_TOKEN, so it is not on the command line. vpk upload uploads only the assets vpk pack listed; --dmg adds the macOS DMG to
the same release with gh, which takes the same token as GH_TOKEN, and so does components-index.json, the component catalog
a packaged app fetches from the latest release.
"""
import argparse
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
import component_index
# app/electron/build.mjs's update repository, whose releases a packaged app checks.
DEFAULT_REPO = 'https://github.com/Paradox07127/Automated-Agentic-Complex'


def channel(releases):
    """The channel vpk pack wrote releases for, from its releases.<channel>.json."""
    feeds = sorted(path.name[len('releases.'):-len('.json')] for path in Path(releases).glob('releases.*.json'))
    if len(feeds) != 1: raise ValueError(f'not one releases.<channel>.json in {releases}: {feeds}')
    return feeds[0]


def upload_command(vpk, repo, version, releases):
    name = channel(releases)
    return [str(vpk), 'upload', 'github', '--repoUrl', repo, '--outputDir', str(releases), '--channel', name,
            '--publish', *(['--pre'] if name.endswith('-beta') else []), '--merge', '--releaseName', version, '--tag', 'v' + version,
            # No check for a newer vpk and no live console widgets in a log.
            '--skip-updates', '--legacyConsole']


def asset_command(repo, version, asset):
    return ['gh', 'release', 'upload', 'v' + version, str(asset), '--repo', repo.removeprefix('https://github.com/'), '--clobber']


def publish(version, releases, repo=DEFAULT_REPO, vpk=None, run=subprocess.run, dmg=None):
    """Upload each releases directory in turn, then the component index and the DMG; vpk defaults to the one
    release.prepare_vpk installs on macOS."""
    if not os.environ.get('VPK_TOKEN'): raise ValueError('VPK_TOKEN is not set')
    env = {}
    if vpk is None:
        import release
        vpk, env = release.prepare_vpk(ROOT / '.local/cache/velopack')
    gh = os.environ | {'GH_TOKEN': os.environ['VPK_TOKEN']}
    # All built first: a directory without its feed stops the publish before any upload.
    commands = [upload_command(vpk, repo, version, path) for path in releases]
    with tempfile.TemporaryDirectory() as out:
        # No release step packs components yet, so the catalog lists none.
        component_index.index([], f'{repo}/releases/download/v{version}/', out)
        for command in commands: run(command, env=os.environ | env, check=True)
        for path in releases:
            name = channel(path)
            if name.endswith('-stable'):
                beta = Path(out) / f"releases.{name.removesuffix('-stable')}-beta.json"
                beta.write_bytes((Path(path) / f'releases.{name}.json').read_bytes())
                commands.append(asset_command(repo, version, beta))
                run(commands[-1], env=gh, check=True)
        commands.append(asset_command(repo, version, Path(out) / component_index.INDEX))
        run(commands[-1], env=gh, check=True)
    if dmg is not None:
        commands.append(asset_command(repo, version, dmg))
        run(commands[-1], env=gh, check=True)
    return commands


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--version', required=True, help='The version vpk packed, as in release-receipt.json or the receipt package_windows.py prints')
    parser.add_argument('--releases', type=Path, action='append', required=True,
                        help="A releases directory vpk pack wrote; repeat for each platform's")
    parser.add_argument('--dmg', type=Path, help="release.py's DMG, uploaded to the same release after the macOS feed")
    parser.add_argument('--repo', default=DEFAULT_REPO, help='The GitHub repository; a test repository for a trial publish')
    parser.add_argument('--vpk', type=Path, help="vpk at app/packaging/velopack.lock.json's version; default: release.py's on macOS")
    args = parser.parse_args()
    try: publish(args.version, args.releases, args.repo, args.vpk, dmg=args.dmg)
    except (ValueError, OSError, subprocess.CalledProcessError) as e: print('publish: ' + str(e), file=sys.stderr); raise SystemExit(2)

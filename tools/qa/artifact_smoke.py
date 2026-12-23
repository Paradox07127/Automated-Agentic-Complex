#!/usr/bin/env python3
"""Smoke check of a signed release app (release.py runs it after signing).

Usage: artifact_smoke.py --app <Agentic Complex.app> --fingerprint <F> [--port N] [--output <json>]
Checks the signature, the build fingerprint and the bundled tools, then launches the app under the gpu lock on a temporary
support dir, with the component archives of components/ beside the app installed. Prints the result JSON; exits 1 on FAIL,
which keeps the temporary directory for its logs.
"""
import argparse
import http.client
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import zipfile

REPO = Path(__file__).resolve().parents[2]

GPU_LOCK = REPO / 'tools/platform/gpu-lock.sh'
PORT = 48811
# Companion's own agentd port; the smoke must never take it.
FORBIDDEN_PORT = 48800
# The Electron shell's arguments for a run that takes no hot key, microphone or window title of the user's.
ELECTRON_ARGUMENTS = ['--no-push-to-talk', '--no-attention']
# Import roots as the VMD import helper sets them: payload/, payload/content, payload/agentd.
CONTENT_PROBE = 'import sys; sys.path[:0] = sys.argv[1:4]; import numpy, content.import_vmd'
# A character package file, a zip: agent/agentd/character_library.py SUFFIX.
PACKAGE_SUFFIX = '.acchar'


class SmokeFailure(Exception):
    pass


def probe_error(name, argv, timeout):
    """None when argv exits 0 within timeout s (None: no limit), else name and the reason."""
    try: run = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as e: return f'{name}: {e}'
    if run.returncode == 0: return None
    # codesign names the reason before the architecture.
    lines = [line for line in run.stderr.strip().splitlines() if not line.startswith('In architecture')]
    return f'{name}: ' + (lines or ['exit %d' % run.returncode])[-1]


def app_plist(app):
    return plistlib.loads((app / 'Contents/Info.plist').read_bytes())


def content_import_error(config):
    agentd = Path(config['agentd_dir'])
    return probe_error('bundled python cannot import numpy and content.import_vmd', [config['python'], '-c', CONTENT_PROBE,
                       str(agentd.parent), str(agentd.parent / 'content'), str(agentd)], 120)


def payload_package(payload):
    """The one package file at the root of a characters.<id> payload, as app/electron/src/main/packaged.ts takes it."""
    found = sorted(path for path in payload.iterdir() if path.name.endswith(PACKAGE_SUFFIX))
    if len(found) != 1: raise SmokeFailure('%s holds %d package files, not one' % (payload, len(found)))
    return found[0]


def install_downloads(app, store):
    """Install the component archives the release directory holds beside app in store, as agentd's component store lays them
    out; the directory of each id."""
    installed = {}
    for path in (app.parent / 'components').glob('*-macos-arm64.json'):
        doc = json.loads(path.read_text(encoding='utf-8'))
        home = store / doc['id']
        with tarfile.open(path.parent / '{id}-{version}-{platform}.tar.gz'.format_map(doc)) as archive:
            archive.extractall(home, filter='data')
        (home / 'component').rename(home / doc['version'])
        installed[doc['id']] = doc['version']
    if installed: (store / 'installed.json').write_text(json.dumps(installed), encoding='utf-8')
    return {id: store / id / version for id, version in installed.items()}


def components(app, support):
    """{id: (payload directory, entrypoints)} of the app's composition and the downloads installed under support."""
    resources = app / 'Contents/Resources'
    lock = json.loads((resources / 'composition.lock.json').read_text(encoding='utf-8'))
    directories = {ref['id']: resources / 'components' / ref['id'] for ref in [lock['host'], *lock['components']]}
    directories |= install_downloads(app, support / 'components')
    return {id: (directory / 'payload',
                 json.loads((directory / 'component.json').read_text(encoding='utf-8'))['entrypoints'])
            for id, directory in directories.items()}


def compose(config, packages, default):
    command = [config['python'], str(Path(config['agentd_dir']) / 'character_tool.py'), 'compose']
    for package in packages: command += ['--package', str(package)]
    if default is not None: command += ['--default', default]
    run = subprocess.run([*command, '--output', str(Path(config['character_catalog']).parent)],
                         capture_output=True, text=True)
    if run.returncode:
        raise SmokeFailure('character compose failed: ' + (run.stderr.strip() or 'exit %d' % run.returncode))


def base_config(app, parts, support, port):
    """The managed paths, no hot key, nothing sensed or shared, and all user state under support."""
    python, launcher = (parts[id][0] / parts[id][1][name]
                        for id, name in (('runtime.python', 'python'), ('agentd', 'launcher')))
    return dict(avatar_app=str(app), avatar_executable=str(app / 'Contents/MacOS/AgenticComplexMetalAvatar'),
        agentd_dir=str(parts['agentd'][0] / 'agentd'), python=str(python), agentd_launcher=str(launcher),
        harness_sites={id: str(parts[id][0]) for id in ('harness.pi',) if id in parts},
        character_catalog=str(support / 'characters/current.json'), agentd_port=port,
        support_dir=str(support), agentd_state_dir=str(support / 'agentd'),
        characters=[], voice_hotkey='', hotkey_quick_input='', hotkey_look='',
        hotkey_toggle_avatar='', hotkey_click_through='', hotkey_radial_menu='', hotkey_selection='',
        plugins=dict(screen_awareness=False, computer_use=False), sense_input_counts=False,
        share_page_text=False, share_window_text=False, share_typed_text=False, share_screenshots=False,
        proactive_speech=False, mute=True,
        system_notifications=False)


def build_config(app, manifest, support, port=PORT):
    parts = components(app, support)
    config = base_config(app, parts, support, port)
    compose(config, [payload_package(parts[id][0]) for id in sorted(parts) if id.startswith('characters.')],
            manifest['defaultCharacter'])
    return config


def app_executable(app):
    return app / 'Contents/MacOS' / app_plist(app)['CFBundleExecutable']


def launch(app, config, label, output):
    with open(output, 'ab') as out:
        return subprocess.Popen(['bash', str(GPU_LOCK), 'release-smoke:' + label, str(app_executable(app)),
                                 '--config', str(config)]
            + ELECTRON_ARGUMENTS, env=dict(os.environ, AAC_LOCK='gpu'),
            stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT)


def wait_log(log, pattern, seconds, proc):
    deadline = time.monotonic() + seconds
    while True:
        # Read before the log: what the app wrote just before it ended still counts.
        ended = proc.poll() is not None or time.monotonic() >= deadline
        match = re.search(pattern, log.read_text(errors='replace', encoding='utf-8')) if log.is_file() else None
        if match or ended: return match
        time.sleep(0.2)


def health_ok(port):
    """A direct connection, whatever the proxy variables say."""
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
    try:
        connection.request('GET', '/health')
        response = connection.getresponse()
        return response.status == 200 and json.loads(response.read()).get('status') == 'ok'
    except (OSError, ValueError):
        return False
    finally:
        connection.close()


def processes(support):
    pattern = ''.join(c if c.isalnum() or c in '/_-' else '[' + c + ']' for c in str(support))
    run = subprocess.run(['pgrep', '-fl', pattern], capture_output=True, text=True)
    return sorted(set(run.stdout.splitlines()))


def agentd_from_bundle(lines, agentd_dir):
    agentd = [line for line in lines if '--state-dir' in line]
    if not agentd: return 'no agentd process names the temp support dir'
    inside = str(agentd_dir)
    outside = [line for line in agentd if inside not in line]
    return 'agentd does not run from %s: %s' % (inside, outside[0]) if outside else None


def default_has_renderer(catalog, character):
    if character is None: return False
    catalog = Path(catalog)
    row = next(row for row in json.loads(catalog.read_text(encoding='utf-8'))['characters'] if row['id'] == character)
    with zipfile.ZipFile(catalog.parent / row['package']) as package:
        return 'render' in json.loads(package.read('character.json'))['components']


def quit_and_reap(pid, proc, support, seconds):
    """SIGTERMs Companion, waits up to seconds for every process of the run to end, SIGKILLs the rest and returns them."""
    if pid is not None:
        try: os.kill(pid, signal.SIGTERM)
        except ProcessLookupError: pass
    elif proc is not None and proc.poll() is None:
        proc.terminate()
    deadline = time.monotonic() + seconds
    while True:
        if proc is not None: proc.poll()
        left = processes(support)
        if not left or time.monotonic() >= deadline: break
        time.sleep(0.2)
    for line in left:
        try: os.kill(int(line.split()[0]), signal.SIGKILL)
        except (ProcessLookupError, ValueError): pass
    if proc is not None:
        try: proc.wait(5)
        except subprocess.TimeoutExpired: proc.kill(); proc.wait()
    return left


def smoke(app, fingerprint, port=PORT, label=None, status_s=90, hello_s=180, quit_s=12, start_s=900):
    """Runs the check; start_s bounds the wait for the gpu lock and the STARTED line, the others count from STARTED."""
    if port == FORBIDDEN_PORT: raise ValueError('artifact smoke must not use Companion port %d' % FORBIDDEN_PORT)
    app = Path(os.path.realpath(app))
    result = dict(schema='agentic-complex-artifact-smoke/v1', app=str(app), fingerprint=fingerprint, port=port,
        result='FAIL', error=None, leftover=[], support_dir=None, layout=None)
    try:
        error = probe_error('codesign --verify --strict --deep', ['codesign', '--verify', '--strict', '--deep', str(app)],
                            None)
        if error: raise SmokeFailure(error)
        found = app_plist(app).get('AgenticComplexBuildFingerprint')
        if found != fingerprint: raise SmokeFailure('Info.plist AgenticComplexBuildFingerprint %s is not %s' % (found, fingerprint))
        manifest = json.loads((app / 'Contents/Resources/distribution.json').read_text(encoding='utf-8'))
        result['layout'] = manifest['layout']
        support = Path(os.path.realpath(tempfile.mkdtemp(prefix='agentic-complex-smoke-')))
        result['support_dir'] = str(support)
        settings = build_config(app, manifest, support, port)
        has_renderer = default_has_renderer(settings['character_catalog'], manifest['defaultCharacter'])
        error = content_import_error(settings) or probe_error(
            'fbx-motion --version', [str(Path(settings['agentd_dir']).parent / 'tools/fbx-motion'), '--version'], 30)
        if error: raise SmokeFailure(error)
        config = support / 'config.json'
        config.write_text(json.dumps(settings, indent=2) + '\n', encoding='utf-8')
        log = support / 'logs/companion.log'
        proc, pid = None, None
        try:
            proc = launch(app, config, label or app.parent.name, support / 'launch.log')
            started = wait_log(log, r'STARTED pid=(\d+)', start_s, proc)
            if not started: raise SmokeFailure('Companion wrote no STARTED line within %d s' % start_s)
            pid, t0 = int(started.group(1)), time.monotonic()
            ready = wait_log(log, r'STATUS agentd=running|ERROR config[^\n]*', status_s, proc)
            if ready and ready.group().startswith('ERROR config'): raise SmokeFailure('companion.log: ' + ready.group())
            if not ready: raise SmokeFailure('no STATUS agentd=running within %d s' % status_s)
            hello = wait_log(log, r'HOSTLINK hello character=(\S+)', max(0, t0 + hello_s - time.monotonic()), proc) if has_renderer else None
            errors = [line for line in log.read_text(errors='replace', encoding='utf-8').splitlines() if 'ERROR config' in line or 'dev_resources' in line]
            if errors: raise SmokeFailure('companion.log: ' + errors[0])
            if has_renderer and not hello: raise SmokeFailure('no HOSTLINK hello character= within %d s' % hello_s)
            if not health_ok(settings['agentd_port']): raise SmokeFailure('GET /health on port %d is not status ok' % settings['agentd_port'])
            error = agentd_from_bundle(processes(support), settings['agentd_dir'])
            if error: raise SmokeFailure(error)
            result['result'] = 'PASS'
        except (SmokeFailure, OSError, ValueError, KeyError) as e:
            result['result'], result['error'] = 'FAIL', str(e)
        finally:
            result['leftover'] = quit_and_reap(pid, proc, support, quit_s)
        if result['leftover']:
            message = '%d process(es) still running %d s after SIGTERM' % (len(result['leftover']), quit_s)
            result['result'], result['error'] = 'FAIL', '; '.join(filter(None, [result['error'], message]))
    except (SmokeFailure, OSError, ValueError, KeyError, StopIteration) as e:
        result['result'], result['error'] = 'FAIL', str(e) or type(e).__name__
    if result['result'] == 'PASS':
        shutil.rmtree(result['support_dir'], ignore_errors=True)
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--app', type=Path, required=True)
    parser.add_argument('--fingerprint', required=True, help='Source fingerprint the app must carry')
    parser.add_argument('--port', type=int, default=PORT)
    parser.add_argument('--output', type=Path, help='Also write the result JSON here')
    args = parser.parse_args(argv)
    try: result = smoke(args.app, args.fingerprint, port=args.port)
    except ValueError as e: parser.error(str(e))
    text = json.dumps(result, indent=2) + '\n'
    if args.output: args.output.write_text(text, encoding='utf-8')
    print(text, end='')
    return 0 if result['result'] == 'PASS' else 1


if __name__ == '__main__':
    sys.exit(main())

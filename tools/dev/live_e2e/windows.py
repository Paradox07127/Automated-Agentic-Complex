"""The setup run.py's WindowsHarness uses on the build host."""
import json
import ntpath

# The fixture's executable: its lower-case name is the window's app id (bundle_id) the helper reports on Windows.
FIXTURE_EXE = 'LiveE2EFixture.exe'
FIXTURE_APP_ID = FIXTURE_EXE.lower()
PRIVACY = {'sense_input_counts': False, 'share_screen_text': False, 'share_typed_text': False,
           'share_screenshots': False, 'proactive_speech': False, 'system_notifications': False}
PLUGINS = {'screen_live': True, 'screen_reading': True, 'computer_use': True, 'screen_awareness': True}
# The shell's own record that the user accepted 协作's first-start notice (app/electron/src/main/ops/guide.ts).
CONSENT = 'live_consent_displays'
# The settings section that saves collaboration's own model key (settingsGroups.json's screen_live keyName).
KEY_SETTING = '实时桌面协作'


def config(existing, root, support, python, port, model):
    existing = existing or {}
    seen = [s for s in existing.get('guide_seen', []) if isinstance(s, str)]
    return {**existing, **PRIVACY,
            'agentd_dir': ntpath.join(root, 'agent', 'agentd'), 'python': python, 'agentd_port': port,
            'support_dir': support, 'agentd_state_dir': ntpath.join(support, 'agentd'),
            'character_catalog': catalog(root), 'onboarding_done': True,
            'live_provider': model, 'live_scope': 'window',
            # The run picks wheel items and reads the bar by their Chinese labels; the host's system language is English.
            'ui_language': 'zh-Hans',
            'plugins': {**existing.get('plugins', {}), **PLUGINS},
            'guide_seen': seen + ([CONSENT] if CONSENT not in seen else [])}


def catalog(root):
    """The test fixture character library: text-only characters, so no renderer starts."""
    return ntpath.join(root, 'agent', 'agentd', 'tests', 'fixtures', 'characters', 'current.json')


def hide_others(existing, apps, fixture=FIXTURE_APP_ID):
    """The exclusion list with every app of `apps` but the fixture; it has no way to name the only one to share."""
    rules = dict(existing or {'schema': 1})
    rules['bundle_ids'] = sorted({*rules.get('bundle_ids', []), *apps} - {fixture})
    return rules


def installed_apps(run):
    """App ids as the helper reports them: executables that run now, and packaged apps."""
    names = run(['powershell', '-NoProfile', '-NonInteractive', '-Command',
                 "Get-Process | ForEach-Object { $_.ProcessName.ToLower() + '.exe' }; "
                 "Get-StartApps | Where-Object { $_.AppID -match '!' } | ForEach-Object { $_.AppID }"])
    return set(names.split('\n')) - {''}


def shell_command(root, config_path, debug_port, ring_after):
    electron = ntpath.join(root, 'app', 'electron')
    return [ntpath.join(electron, 'node_modules', 'electron', 'dist', 'electron.exe'), electron, '--config', config_path,
            '--no-push-to-talk', f'--remote-debugging-port={debug_port}', f'--open-desktop-command=ring@{ring_after}']


def build_command(source, exe, references=('System.Windows.Forms', 'System.Drawing')):
    quote = lambda path: "'" + str(path).replace("'", "''") + "'"  # noqa: E731
    return (f'Add-Type -LiteralPath {quote(source)} -OutputAssembly {quote(exe)} -OutputType WindowsApplication '
            f'-ReferencedAssemblies {",".join(map(quote, references))}')


def new_profile(folder):
    """A new user directory for Chrome. In one Chrome tests the Windows account for an empty password (LogonUser), a failed logon that
    counts towards the account's lockout, unless its state says a password this new or newer was tested."""
    folder.mkdir(parents=True)
    (folder / 'Local State').write_text(json.dumps({'password_manager': {
        'os_password_blank': False, 'os_password_last_changed': str(2 ** 62)}}), encoding='utf-8')
    return folder


def person_present(idle_seconds, now, own_input_until, window=60):
    """Whether a person used the host within `window` s; input before `own_input_until` is the run's own, None a person's."""
    return idle_seconds is None or (idle_seconds < window and now - idle_seconds > own_input_until)


def tree(state):
    if not state:
        return {'windows': []}
    controls = [{'role': 'Button', 'title': title} for title in state.get('buttons', [])]
    controls += [{'role': 'Text', 'value': state.get('text', '')}, {'role': 'Edit', 'value': state.get('notes', '')}]
    return {'windows': [{'title': state.get('title', ''), 'controls': controls}]}

"""The Windows half of the live end-to-end run's setup, pure: the run's own config.json and allow list, the shell's command,
the fixture's build command and its read-back. run.py's WindowsHarness uses it on the build host."""
import ntpath

# The fixture's executable: its lower-case name is the window's app id (bundle_id) the helper reports on Windows.
FIXTURE_EXE = 'LiveE2EFixture.exe'
FIXTURE_APP_ID = FIXTURE_EXE.lower()
# What packaged.ts and the dev console default to for what the shell may sense and share.
PRIVACY = {'sense_input_counts': False, 'share_page_text': False, 'share_window_text': False, 'share_typed_text': False,
           'share_screenshots': False, 'proactive_speech': False, 'system_notifications': False}
PLUGINS = {'screen_live': True, 'screen_reading': True, 'computer_use': True, 'screen_awareness': True}
# The shell's own record that the user accepted 协作's first-start notice (app/electron/src/main/ops/guide.ts).
CONSENT = 'live_consent'
# The settings section that saves collaboration's own model key (settingsGroups.json's screen_live keyName).
KEY_SETTING = '实时桌面协作'


def config(existing, root, support, python, port, model):
    """config.json of the run's support directory: `existing`'s settings, the keys the run needs recomputed."""
    existing = existing or {}
    seen = [s for s in existing.get('guide_seen', []) if isinstance(s, str)]
    return {**PRIVACY, **existing,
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


def allow_only_fixture(existing):
    """agentd's blacklist.json in allow mode with only the fixture's app allowed."""
    rules = dict(existing or {'schema': 1})
    rules.update(mode='allow', allow={'bundle_ids': [FIXTURE_APP_ID], 'app_names': [], 'domains': []})
    return rules


def shell_command(root, config_path, debug_port, ring_after):
    """The shell as run --electron starts it, with attention on, a loopback debugging port and the wheel opened by its
    test switch."""
    electron = ntpath.join(root, 'app', 'electron')
    return [ntpath.join(electron, 'node_modules', 'electron', 'dist', 'electron.exe'), electron, '--config', config_path,
            '--no-push-to-talk', f'--remote-debugging-port={debug_port}', f'--open-desktop-command=ring@{ring_after}']


def build_command(source, exe):
    """The Windows PowerShell line that compiles the fixture's C# into a windowed executable."""
    quote = lambda path: "'" + str(path).replace("'", "''") + "'"  # noqa: E731
    return (f'Add-Type -LiteralPath {quote(source)} -OutputAssembly {quote(exe)} -OutputType WindowsApplication '
            '-ReferencedAssemblies System.Windows.Forms,System.Drawing')


def person_present(idle_seconds, now, own_input_until, window=60):
    """Whether the console's last keyboard or mouse input, `idle_seconds` before `now`, was a person's within `window`
    seconds: input before `own_input_until` (the end of the run's last request, when the helper may have clicked) is the
    run's own. An unknown reading (None) counts as a person."""
    return idle_seconds is None or (idle_seconds < window and now - idle_seconds > own_input_until)


def tree(state):
    """The fixture's own state file as the read-back tree evidence.py reads: one window, its buttons and step text."""
    if not state:
        return {'windows': []}
    controls = [{'role': 'Button', 'title': title} for title in state.get('buttons', [])]
    controls += [{'role': 'Text', 'value': state.get('text', '')}, {'role': 'Edit', 'value': state.get('notes', '')}]
    return {'windows': [{'title': state.get('title', ''), 'controls': controls}]}

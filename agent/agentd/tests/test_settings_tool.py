"""settings_update: a few of the user's settings, each change applied directly."""
import json
from pathlib import Path
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from support import enable_plugins
from brain.language import ReplyLanguage
from character_agent.services.orchestration import OrchestrationTurn
from daemon.agentd_server import AgentdServer
from daemon.arguments import carry_over_silence
from infra.store import open_store
from personal.memory import Memory


class SettingsToolTests(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, 'personal_agent')
        import tempfile
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = open_store(Path(self.tmp.name) / 'agentd.sqlite')
        self.addCleanup(self.db.close)
        self.now = time.mktime((2026, 11, 4, 12, 0, 0, 0, 0, -1))
        with patch.object(AgentdServer, 'server_bind'), patch.object(AgentdServer, 'server_activate'):
            self.server = AgentdServer(('127.0.0.1', 48811), 'hook', 'ui', events_token='events')
        self.addCleanup(self.server.server_close)
        self.server._stopped.set()
        self.server._ticker.join(2)
        self.server.clock = lambda: self.now
        self.server.memory = Memory(self.db)
        self.server.gate.enabled = True
        self.server.gate.set_quiet(False, [[22 * 60, 8 * 60]])
        self.server.gate.set_muted(['break'])
        self.runtime = {'reply_language': 'auto'}
        self.controller = self.server.character_agent = SimpleNamespace(
            jobs=SimpleNamespace(), server=self.server, close=lambda: None,
            settings=SimpleNamespace(snapshot=lambda: dict(self.runtime)), reply_language=ReplyLanguage(),
            configure=Mock(side_effect=lambda data: self.runtime.update(data)),
            knowledge=lambda: SimpleNamespace(sanitize=lambda value, **kw: value),
            semantic=SimpleNamespace(reply=lambda: 'zh-Hans'))

    def turn(self):
        turn = OrchestrationTurn(self.controller, '把设置改一下', {}, self.server.character, None, 'run-1')
        turn.open(lambda: True)
        return turn

    def state(self):
        gate = self.server.gate
        return (gate.enabled, gate.quiet_settings, sorted(gate.muted), self.server.paused_until, self.runtime['reply_language'])

    def test_update_keeps_what_it_does_not_name(self):
        self.turn().call('settings_update', {'quiet_enabled': True})
        self.assertEqual(self.state(), (True, (True, [[22 * 60, 8 * 60]]), ['break'], None, 'auto'))
        self.turn().call('settings_update', {'quiet_ranges': []})
        self.assertEqual(self.server.gate.quiet_settings, (True, []))
        self.controller.configure.assert_not_called()

    def test_speaking_on_her_own_turned_off_in_chat_stops_every_kind_and_is_the_setting_the_page_reads(self):
        config = Path(self.tmp.name) / 'config.json'
        config.write_text('{"interaction_preset": "active"}', encoding='utf-8')
        self.server.privacy_config = str(config)
        for on, reason in ((False, 'disabled'), (True, None)):
            self.assertEqual(self.turn().call('settings_update', {'proactive_speech': on})['proactive_speech'], on)
            self.assertEqual({kind: self.server.gate.check(kind) for kind in ('comment', 'back', 'stuck', 'thought', 'session')},
                             dict.fromkeys(('comment', 'back', 'stuck', 'thought', 'session'), reason))
            self.assertEqual(json.loads(config.read_text(encoding='utf-8')),
                             {'interaction_preset': 'active', 'proactive_speech': on})

    def test_the_two_older_ways_to_silence_her_carry_over_once(self):
        config = Path(self.tmp.name) / 'config.json'
        for saved, companion, after in (
                ({}, 'false', {'proactive_speech': False}),
                ({'interaction_preset': 'quiet'}, None, {'interaction_preset': 'balanced', 'proactive_speech': False}),
                ({'interaction_preset': 'active'}, 'true', {'interaction_preset': 'active'})):
            with self.subTest(saved=saved, companion=companion):
                config.write_text(json.dumps(saved), encoding='utf-8')
                if companion is not None:
                    with self.db:
                        self.db.execute("INSERT INTO proactive_settings (key, value) VALUES ('companion_mode', ?)", (companion,))
                args = SimpleNamespace(privacy_config=str(config), settings_unread=False, proactive=True)
                carry_over_silence(args, self.db)
                self.assertEqual(json.loads(config.read_text(encoding='utf-8')), after)
                self.assertEqual(args.proactive, after.get('proactive_speech', True))
                self.assertEqual(self.db.execute('SELECT * FROM proactive_settings').fetchall(), [])

    def test_settings_outside_the_list_are_refused_and_nothing_changes(self):
        before = self.state()
        for args in ({}, {'backend': 'codex'}, {'scope_id': 'scope-1'}, {'blacklist': []}, {'credential': 'x'},
                     {'quiet_enabled': True, 'history_retention': '7d'}):
            with self.subTest(args=args):
                self.assertIn('error', self.turn().call('settings_update', args))
        self.assertEqual(self.state(), before)
        self.controller.configure.assert_not_called()

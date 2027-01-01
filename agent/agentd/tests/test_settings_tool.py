"""app_config_change: a few of the user's settings, each change applied directly and undone by one button."""
from pathlib import Path
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from support import enable_plugins
from brain.language import ReplyLanguage
from character_agent.services.product_guide import ProductGuideTurn, apply_config_changes, read_settings
from tool_gateway.registry import Offer
from daemon.agentd_server import AgentdServer
from daemon.arguments import carried_silence, carry_over_silence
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
            jobs=None, server=self.server, close=lambda: None, forget_sessions=lambda: None, semantic=SimpleNamespace(recheck=lambda: None),
            settings=SimpleNamespace(snapshot=lambda: dict(self.runtime)), reply_language=ReplyLanguage(),
            store=Mock(), configure=Mock(), follow_choices=self.runtime.update,
            knowledge=lambda: SimpleNamespace(sanitize=lambda value, **kw: value))

    def turn(self):
        turn = ProductGuideTurn(self.controller, 'run-1')
        turn.open(lambda: True)
        return turn

    def change(self, args, turn=None):
        turn = turn or self.turn()
        _, args, error = Offer('actions', [turn]).admit('app_config_change', args)
        return error or turn.call('app_config_change', args)

    def state(self):
        gate = self.server.gate
        return (gate.enabled, gate.quiet_settings, sorted(gate.muted), self.server.quiet_until, self.runtime['reply_language'])

    def test_update_keeps_what_it_does_not_name(self):
        self.change({'quiet_enabled': True})
        self.assertEqual(self.state(), (True, (True, [[22 * 60, 8 * 60]]), ['break'], None, 'auto'))
        self.change({'quiet_ranges': []})
        self.assertEqual(self.server.gate.quiet_settings, (True, []))
        self.controller.configure.assert_not_called()

    def test_speaking_on_her_own_turned_off_in_chat_stops_every_kind_and_is_the_setting_the_page_reads(self):
        saved = {}
        self.server.save_settings = lambda values, run_id=None: saved.update(values)
        for on, reason in ((False, 'disabled'), (True, None)):
            self.assertTrue(self.change({'proactive_speech': on})['applied'])
            self.assertEqual(read_settings(self.controller)['proactive_speech'], on)
            self.assertEqual({kind: self.server.gate.check(kind) for kind in ('comment', 'back', 'stuck', 'thought', 'session')},
                             dict.fromkeys(('comment', 'back', 'stuck', 'thought', 'session'), reason))
            self.assertEqual(saved, {'proactive_speech': on})
        self.server.save_settings = lambda values, run_id=None: 'timeout'
        before = self.state()
        self.assertEqual(self.change({'proactive_speech': False, 'quiet_enabled': True})['error']['code'],
                         'setting_not_saved')
        self.assertEqual(self.state(), before)

    def test_one_undo_puts_back_everything_one_reply_changed(self):
        self.server.save_settings = lambda values, run_id=None: None
        self.server.set_quiet_until(self.now + 600)
        self.server.ui_language = 'ja'
        before, turn = self.state(), self.turn()
        self.change({'proactive_speech': False, 'muted': [], 'quiet_minutes': 0}, turn)
        self.change({'quiet_ranges': [[60, 120]], 'quiet_minutes': 30, 'reply_language': 'harness'}, turn)
        self.assertNotEqual(self.state(), before)
        [undo] = turn.guide_actions
        self.assertEqual((undo['kind'], undo['label']), ('undo_settings', '元に戻す'), 'no reply language: the interface language')
        self.assertTrue(apply_config_changes(self.server, undo['changes'])['applied'])
        self.assertEqual(self.state(), before)

    def test_an_older_companion_switch_that_silenced_her_becomes_the_setting_once_the_shell_saved_it(self):
        with self.db:
            self.db.execute("INSERT INTO proactive_settings (key, value) VALUES ('companion_mode', 'false')")
        answers, saved = ['timeout', None], []
        self.server.save_settings = lambda values: (saved.append(values), answers.pop(0))[1]
        self.server._stopped = SimpleNamespace(wait=lambda s: self.assertTrue(carried_silence(self.db)))
        carry_over_silence(self.server, self.db)
        self.assertEqual(saved, [{'proactive_speech': False}] * 2)
        self.assertFalse(carried_silence(self.db))
        self.server._stopped = threading.Event()

    def test_settings_outside_the_list_are_refused_and_nothing_changes(self):
        before = self.state()
        for args in ({}, {'backend': 'codex'}, {'scope_id': 'scope-1'}, {'blacklist': []}, {'openai_api_key': 'x'},
                     {'plugins': {'no_such_plugin': True}}, {'quiet_ranges': [[60, 60]]}, {'quiet_until': 0},
                     {'quiet_enabled': True, 'history_retention': '7d'}):
            with self.subTest(args=args):
                self.assertIn('error', self.change(args))
        self.assertEqual(self.state(), before)
        self.controller.configure.assert_not_called()

"""The focus-session tools a typed turn offers: focus_start, focus_status and focus_stop."""
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra import plugins  # noqa: E402
import test_character_agent_integration as integration  # noqa: E402
from test_character_agent_runtime import chat  # noqa: E402

FOCUS = ['focus_start', 'focus_status', 'focus_stop']


class FocusToolTests(integration.IntegrationFixture):
    def using(self, *calls):
        """Runs from now on make calls, (name, args) pairs, first; returns their results in order."""
        results = []
        def script(session, prompt, options):
            for name, args in calls:
                results.append((yield from session.use(options, name, args)))
            yield from chat(session, prompt, options)
        self.script = script
        return results

    def test_a_typed_turn_starts_a_focus_session_through_the_tool(self):
        results = self.using(('focus_start', {'minutes': 25}))
        self.line('陪我专注 25 分钟')
        self.assertTrue(set(FOCUS) <= {d['name'] for d in self.definitions[-1]})
        focus = self.server.focus.public()
        self.assertEqual((focus['minutes'], focus['started_by']), (25, 'user'))
        self.assertEqual(results[0]['focus']['minutes'], 25)
        self.assertTrue(self.server.gate.focus)

    def test_minutes_outside_the_range_and_a_second_start_are_refused(self):
        results = self.using(('focus_start', {'minutes': 0}), ('focus_start', {'minutes': 30}),
                             ('focus_start', {'minutes': 30}))
        self.line('陪我专注 30 分钟')
        self.assertIn('error', results[0])
        self.assertEqual(results[2]['error']['code'], 'focus_running')
        self.assertEqual(self.server.focus.public()['minutes'], 30)

    def test_status_reports_the_remaining_minutes(self):
        now = 1793448000.0
        self.server.clock = lambda: now
        self.server.focus_start(25)
        now += 10 * 60 + 5
        results = self.using(('focus_status', {}))
        self.line('还剩多久？')
        self.assertEqual(results[0]['focus']['remaining_minutes'], 15)
        self.assertEqual(results[0]['focus']['minutes'], 25)

    def test_status_without_a_session_is_none(self):
        results = self.using(('focus_status', {}))
        self.line('我在专注吗？')
        self.assertEqual(results[0], {'focus': None})

    def test_stop_ends_the_session(self):
        self.server.focus_start(25)
        results = self.using(('focus_stop', {}), ('focus_stop', {}))
        self.line('我做完了')
        self.assertFalse(self.server.focus.running())
        self.assertFalse(self.server.gate.focus)
        self.assertEqual(results[0], {'focus': None, 'stopped': True})
        self.assertEqual(results[1]['error']['code'], 'no_focus')

    def test_her_own_lines_cannot_start_a_focus_session(self):
        results = self.using(('focus_start', {'minutes': 25}))
        trace = {'remember': True, 'reset': None, 'history': None}
        self.controller.prepare('gift-1', 'hello', threading.Event(), self.server.turn_generation, 'gift', trace)
        self.assertEqual(results[0]['error']['code'], 'tool_not_allowed_in_mode')
        self.assertFalse(self.server.focus.running())

    def test_light_ai_off_offers_no_focus_tool(self):
        from character_agent.services.orchestration import OrchestrationTurn
        with patch.dict(plugins.resolved, light_ai=False):
            self.assertEqual(set(FOCUS) & {d['name'] for d in OrchestrationTurn.catalog()}, set())
            self.controller.configure({'backend': 'claude', 'runtime_source': 'local', 'auth_source': 'existing_login',
                                       'provider': ''})
            results = self.using(('focus_start', {'minutes': 25}))
            self.line('陪我专注 25 分钟')
        self.assertEqual(set(FOCUS) & {d['name'] for d in self.definitions[-1]}, set())
        self.assertEqual(results[0]['error']['code'], 'tool_not_available')
        self.assertFalse(self.server.focus.running())


class FocusRegistryTests(unittest.TestCase):
    def test_start_and_stop_need_the_users_turn_and_status_also_reads_in_side_turns(self):
        from tool_gateway.registry import BUILTIN
        for name in ('focus_start', 'focus_stop'):
            spec = BUILTIN[name]
            self.assertEqual((spec.family, spec.effect, spec.grant, spec.modes),
                             ('orchestration', 'write', 'run_actions', frozenset({'actions'})))
        spec = BUILTIN['focus_status']
        self.assertEqual((spec.family, spec.effect, spec.grant, spec.modes),
                         ('orchestration', 'read', 'none', frozenset({'actions', 'read_only'})))


if __name__ == '__main__':
    unittest.main()

"""The focus-session tools a typed turn offers: focus_start, focus_status and focus_stop."""
from pathlib import Path
import sys
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra import plugins  # noqa: E402
from support import until  # noqa: E402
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

    def test_stop_ends_the_session(self):
        self.server.focus_start(25)
        results = self.using(('focus_stop', {}), ('focus_stop', {}))
        self.line('我做完了')
        self.assertFalse(self.server.focus.running())
        self.assertFalse(self.server.gate.focus)
        self.assertEqual(results[0], {'focus': None, 'stopped': True})
        self.assertEqual(results[1]['error']['code'], 'no_focus')

    def test_ending_early_through_the_tool_shows_the_recap_card(self):
        self.server.focus_start(25)
        before = self.server.feed.seq
        self.using(('focus_stop', {}))
        self.line('我做完了')
        [said] = [i['data'] for i in self.server.feed.since(before) if i['event'] == 'announce']
        self.assertEqual(said['kind'], 'focus_done')
        self.server.stack_view.announce(said)
        self.server.stack_view.refresh()
        [card] = [c for c in self.server.stack_view.view()['cards'] if c.get('variant') == 'done']
        self.assertEqual(card['title'], said['headline'])

    def test_a_session_that_runs_out_shows_its_recap_beside_her_on_its_card_and_in_the_conversation(self):
        self.server.gate.enabled = True
        self.server.focus_start(25)
        before = self.server.feed.seq
        with patch.object(self.server.focus, 'clock', return_value=time.time() + 26 * 60):
            self.server._focus_due()
        [said] = [i['data'] for i in self.server.feed.since(before) if i['event'] == 'announce']
        self.assertEqual(said['kind'], 'focus_done')
        lines = until(self, lambda: [i['data'] for i in self.server.feed.since(before)
                                     if i['event'] == 'line' and i['data']['final']], message='no line beside her')
        self.assertEqual(''.join(i['data']['text_delta'] for i in self.server.feed.since(before)
                                 if i['event'] == 'line' and i['data']['line_id'] == lines[0]['line_id']), said['headline'])
        self.server.stack_view.announce(said)
        self.server.stack_view.refresh()
        [card] = [c for c in self.server.stack_view.view()['cards'] if c.get('variant') == 'done']
        self.assertEqual(card['title'], said['headline'])
        row = integration.history_rows(self.server.history)[-1]
        self.assertEqual((row['source'], row['reply'], row['state']), ('announce', said['headline'], 'completed'))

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


class FocusWordingTests(unittest.TestCase):
    """The model's wording only: whether a real model follows it is checked in the app."""

    def test_focus_stop_says_to_end_at_once_with_time_left(self):
        from character_agent.services.focus_tool import FocusTurn
        stop = next(t['description'] for t in FocusTurn.tool_definitions() if t['name'] == 'focus_stop')
        self.assertIn('however much time is left', stop)
        self.assertIn('do not offer to let it run', stop)

    def test_her_rules_and_result_hints_name_no_receipt(self):
        from character_agent.services.memory_service import MemoryTurn
        from character_agent.services.personal import PERSONAL_INSTRUCTIONS
        [memory] = MemoryTurn.tool_definitions()
        for text in (PERSONAL_INSTRUCTIONS, memory['description']):
            self.assertNotIn('receipt', text.lower())
        self.assertIn('tool results', PERSONAL_INSTRUCTIONS)


if __name__ == '__main__':
    unittest.main()

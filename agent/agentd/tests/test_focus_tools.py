"""The focus-session tools a typed turn offers: focus_start, focus_status and focus_stop."""
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from daemon.line import Line  # noqa: E402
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

    def test_a_session_that_runs_out_shows_its_recap_beside_her_on_its_card_and_in_the_conversation(self):
        self.server.gate.enabled = True
        self.server.focus_start(25)
        now = self.server.user_now
        for second in range(25 * 60):
            now.coarse({'ts': now.clock() + second, 'idle_s': 1, 'input': {'switches_60s': 0}})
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
        trace = {'remember': True, 'history': None}
        self.controller.prepare('gift-1', 'hello', Line(self.server), self.server.turn_generation, 'gift', trace)
        self.assertEqual(results[0]['error']['code'], 'tool_not_allowed_in_mode')
        self.assertFalse(self.server.focus.running())


if __name__ == '__main__':
    unittest.main()

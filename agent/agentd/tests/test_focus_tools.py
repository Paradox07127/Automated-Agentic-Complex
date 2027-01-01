"""The focus session from what the user says or clicks to what she tells them."""
from pathlib import Path
import sys
import time
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from daemon.line import Line  # noqa: E402
import support  # noqa: E402
from support import until  # noqa: E402
import test_character_agent_integration as integration  # noqa: E402
from test_character_agent_runtime import chat  # noqa: E402

FOCUS = ['focus_start', 'focus_extend', 'focus_skip_break', 'focus_status', 'focus_stop']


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

    def test_rounds_run_from_one_call_and_the_user_can_add_time_and_skip_a_break(self):
        results = self.using(('focus_start', {'minutes': 25, 'rounds': 4, 'break_minutes': 5}), ('focus_extend', {'minutes': 10}),
                             ('focus_extend', {'minutes': 10}), ('focus_skip_break', {}))
        self.line('专注 25 分钟休息 5 分钟来 4 轮，第一轮多 10 分钟')
        self.assertEqual([results[0]['focus'][key] for key in ('state', 'round', 'rounds', 'minutes', 'break_minutes', 'remaining_minutes')],
                         ['focus', 1, 4, 25, 5, 25])
        # The harness may send a call again: it adds the time once.
        self.assertEqual([r['focus']['remaining_minutes'] for r in results[1:3]], [35, 35])
        self.assertEqual(results[3]['error']['code'], 'no_break')
        with patch.object(self.server.focus, 'clock', return_value=time.time() + 36 * 60):  # no tick has seen the end of the round
            results = self.using(('focus_status', {}), ('focus_skip_break', {}))
            self.line('不休息了，继续')
        self.assertEqual([(r['focus']['state'], r['focus']['round']) for r in results], [('break', 1), ('focus', 2)])
        self.assertIn('you keep the user company in a focus session: the break after round 1 of 4, until ', self.sessions[-1].calls[-1]['prompt'])
        self.assertTrue(self.server.gate.focus)

    def test_the_end_of_a_break_is_said_and_rung_though_the_user_left_the_computer(self):
        self.server.gate.enabled = True
        self.server.focus_start(25, rounds=2, break_minutes=5)
        self.server.gate.user = lambda: support.user(presence='away', stage='offstage')
        said = []
        for minutes in (26, 31):
            before = self.server.feed.seq
            with patch.object(self.server.focus, 'clock', return_value=time.time() + minutes * 60):
                self.server._focus_due()
            said += [i['data'] for i in self.server.feed.since(before) if i['event'] == 'announce']
        self.assertEqual([(line['kind'], line['speak']) for line in said], [('focus_round', False), ('focus_back', True)])
        for line in said:
            self.server.stack_view.announce(line)
        self.server.stack_view.refresh()
        self.assertEqual({c['title']: (c['variant'], c['presentation']['mode']) for c in self.server.stack_view.view()['cards']},
                         {said[0]['headline']: ('done', 'card'), said[1]['headline']: ('done', 'sound')})

    def test_the_mark_beside_her_adds_time_and_tells_the_round(self):
        self.assertEqual(self.request('POST', '/focus/extend', {'minutes': 5}), (409, {'error': 'no_focus'}))
        until = self.server.focus_start(25, rounds=2)['until']
        self.assertEqual(self.request('POST', '/focus/extend', {'minutes': 5}), (200, {'ok': True}))
        self.assertEqual(self.request('GET', '/desktop/presence')[1]['focus'], {'until': until + 300, 'round': 1, 'rounds': 2, 'resting': False})
        with patch.object(self.server.focus, 'clock', return_value=until + 11 * 60):  # the break is over, which no tick has seen
            second = {'until': until + (5 + 5 + 25) * 60, 'round': 2, 'rounds': 2, 'resting': False}
            self.assertEqual(self.request('GET', '/desktop/presence')[1]['focus'], second)
            self.assertEqual(self.request('POST', '/focus/extend', {'minutes': 5}), (200, {'ok': True}))
            self.assertEqual(self.request('GET', '/desktop/presence')[1]['focus'], {**second, 'until': second['until'] + 300})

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
        trace = {'remember': True, 'trace_generation': None}
        self.controller.prepare('gift-1', 'hello', Line(self.server), self.server.turn_generation, 'gift', trace)
        self.assertEqual(results[0]['error']['code'], 'tool_not_allowed_in_mode')
        self.assertIsNone(self.server.focus.public())

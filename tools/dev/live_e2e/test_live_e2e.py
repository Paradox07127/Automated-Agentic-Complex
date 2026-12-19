"""The live end-to-end run's pure parts: log and journal parsing, read-back checks and the report's maths."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import evidence  # noqa: E402

AGENTD = """2026-12-18T10:00:00.000-05:00 pid=7 INFO live.session: live session on
2026-12-18T10:01:05.500-05:00 pid=7 INFO live.session: live session dormant
2026-12-18T10:01:06.000-05:00 pid=7 WARNING daemon.tracing: trace window.decided refused: bad attrs.push
2026-12-18T10:01:07.000-05:00 pid=7 ERROR live.session: live session events failed
Traceback (most recent call last):
  File "x.py", line 1
2026-12-18T10:02:00.000-05:00 pid=7 INFO live.session: live session summary: cause=user ended=stopped seconds=120 requests=9 turns=3 writes=2 unknown=0 dormant=1
"""
SHELL = """2026-12-18T10:00:00.100-05:00 pid=5 companion: LIVE session on
2026-12-18T10:00:01.000-05:00 pid=5 companion: ERROR config: bad value
2026-12-18T10:02:00.100-05:00 pid=5 companion: collaboration ended: cause=user failed=none seconds=120 frames=40 inputs_own=0 inputs_taken=0
"""
T0 = evidence.epoch('2026-12-18T10:00:00.000-05:00')


def step(trace, ms, stage, status='ok', **attrs):
    return {'t': T0 + 10 + ms / 1000, 'status': status, 'trace': trace, 'attrs': {'stage': stage, 'elapsed_ms': ms, **attrs}}


class LogTest(unittest.TestCase):
    def test_lines_keep_tracebacks_with_their_line(self):
        lines = evidence.log_lines(AGENTD)
        self.assertEqual(len(lines), 5)
        self.assertEqual(lines[3]['level'], 'ERROR')
        self.assertIn('Traceback', lines[3]['message'])
        self.assertEqual(lines[0]['t'], T0)

    def test_problems_are_agentd_levels_and_shell_words(self):
        agentd = evidence.problems(evidence.log_lines(AGENTD))
        self.assertEqual([line['level'] for line in agentd], ['WARNING', 'ERROR'])
        shell = evidence.problems(evidence.log_lines(SHELL))
        self.assertEqual([line['message'] for line in shell], ['ERROR config: bad value'])
        self.assertEqual(evidence.raw_problems('ok\n[12:ERROR:gpu.cc] lost\nWarning lower case\n'), ['[12:ERROR:gpu.cc] lost'])

    def test_summary_fields(self):
        lines = evidence.log_lines(AGENTD + SHELL)
        summary = [evidence.fields(line['message'], 'live session summary:') for line in lines if 'summary:' in line['message']]
        self.assertEqual(summary, [{'cause': 'user', 'ended': 'stopped', 'seconds': 120, 'requests': 9, 'turns': 3, 'writes': 2,
                                    'unknown': 0, 'dormant': 1}])
        ended = evidence.fields(SHELL.splitlines()[2], 'collaboration ended:')
        self.assertEqual((ended['cause'], ended['frames']), ('user', 40))
        self.assertIsNone(evidence.fields('other', 'collaboration ended:'))

    def test_first_line_after(self):
        lines = evidence.log_lines(AGENTD)
        self.assertEqual(evidence.first(lines, 'live session dormant'), T0 + 65.5)
        self.assertIsNone(evidence.first(lines, 'live session dormant', after=T0 + 66))


class JournalTest(unittest.TestCase):
    def test_turns_group_steps_and_count(self):
        rows = [step('a', 0, 'input'), step('a', 400, 'command', 'failed', reason='bad_json'),
                step('a', 900, 'receipt', op='click', sent=True, verified=True),
                step('a', 1200, 'narrate', kind='progress', step=1), step('a', 2000, 'receipt', op='click', sent=True, verified=False),
                step('a', 2500, 'ignored', reason='read_only_check'),
                step('a', 3000, 'end', 'unknown', reason='sent', dispatched=2, verified=1,
                     timings_ms={'submit_to_first_action': 850.5}, counts={'requests': 3}),
                step('b', 0, 'input'), step('b', 100, 'end', 'blocked', reason='no_target')]
        out = evidence.turns(rows)
        self.assertEqual([t['trace'] for t in out], ['a', 'b'])
        a = out[0]
        self.assertAlmostEqual(a['started'], T0 + 10)
        self.assertEqual(a['end'], {'status': 'unknown', 'reason': 'sent', 'ms': 3000, 'dispatched': 2, 'verified': 1})
        self.assertEqual(a['timings_ms'], {'submit_to_first_action': 850.5})
        self.assertEqual((a['progress_ms'], a['command_failures'], a['ignored']), ([1200], ['bad_json'], ['read_only_check']))
        self.assertEqual((a['receipts_unverified'], a['first_receipt_ms']), (1, 900))
        counts = evidence.journal_counts(out)
        self.assertEqual(counts, {'requests_journaled': 2, 'unknown_results': 1, 'refusals': ['no_target'], 'malformed_lines': 1,
                                  'ignored_lines': 1, 'unverified_receipts': 1})

    def test_a_turn_without_end(self):
        out = evidence.turns([step('c', 50, 'input')])
        self.assertIsNone(out[0]['end'])
        self.assertEqual(out[0]['timings_ms'], {})


class ReadBackTest(unittest.TestCase):
    TREE = {'windows': [{'title': 'Live E2E Fixture', 'controls': [
        {'role': 'AXButton', 'subrole': 'AXCloseButton'}, {'role': 'AXButton', 'subrole': 'AXMinimizeButton'},
        {'role': 'AXStaticText', 'value': 'Step 4 of 12'}, {'role': 'AXButton', 'title': 'Back'},
        {'role': 'AXButton', 'title': 'Next'}, {'role': 'AXButton', 'title': 'Reset'}, {'role': 'AXTextField', 'value': ''}]}]}

    def test_step_and_buttons(self):
        self.assertEqual(evidence.step_of(self.TREE), (4, 12))
        self.assertIsNone(evidence.step_of({'windows': []}))
        self.assertEqual(evidence.content_buttons(self.TREE, 'Live E2E Fixture'), ['Back', 'Next', 'Reset'])

    def test_answer_names_the_count_only(self):
        self.assertTrue(evidence.answer_matches('这个窗口里有 3 个按钮：Back、Next 和 Reset。', 3))
        self.assertTrue(evidence.answer_matches('有三个按钮。', 3))
        self.assertFalse(evidence.answer_matches('有 6 个按钮。', 3))
        self.assertFalse(evidence.answer_matches('有三个按钮，加上标题栏的 3 个共 6 个。', 3))
        self.assertFalse(evidence.answer_matches('', 3))

    def test_presses_between(self):
        ledger = [{'t': 1, 'event': 'reset'}, {'t': 2, 'event': 'press', 'button': 'Next'},
                  {'t': 3, 'event': 'press', 'button': 'Back'}, {'t': 4, 'event': 'press', 'button': 'Next'}]
        self.assertEqual(len(evidence.presses_between(ledger, 2)), 3)
        self.assertEqual(len(evidence.presses_between(ledger, 2, 4, button='Next')), 1)

    def test_status_record(self):
        record = [{'t': 5.0, 'text': 'b', 'reply': True}, {'t': 1.0, 'text': 'a', 'reply': False}]
        self.assertEqual([r['text'] for r in evidence.status_after(record, 0)], ['a', 'b'])
        self.assertEqual(evidence.first_status(record, 0.5, lambda r: r['reply']), 4500)
        self.assertIsNone(evidence.first_status(record, 6, lambda r: True))


class ReportTest(unittest.TestCase):
    def test_usage_delta_restarts_with_a_new_session(self):
        before = {'_session': 's1', 'requests': 4, 'input_tokens': 100, 'model': 'm'}
        self.assertEqual(evidence.usage_delta(before, {'_session': 's1', 'requests': 6, 'input_tokens': 160, 'model': 'm'}),
                         {'requests': 2, 'input_tokens': 60})
        self.assertEqual(evidence.usage_delta(before, {'_session': 's2', 'requests': 1}), {'requests': 1})
        self.assertEqual(evidence.usage_delta(before, {}), {})

    def test_medians_and_rates(self):
        self.assertEqual(evidence.median([3, None, 1, 2]), 2)
        self.assertEqual(evidence.median([1, 2]), 1.5)
        self.assertIsNone(evidence.median([None]))
        repeats = [{'status': 'ran', 'metrics': {'x_ms': 100, 'ok': True}}, {'status': 'ran', 'metrics': {'x_ms': 300, 'ok': False}},
                   {'status': 'ran', 'metrics': {'x_ms': 200, 'ok': True}}, {'status': 'not run', 'metrics': {'x_ms': 1}}]
        self.assertEqual(evidence.summarize(repeats), {'x_ms': 200, 'ok': '2/3'})

    def test_render(self):
        report = {'started': 'now', 'commit': 'abc', 'model': 'mini', 'scope': 'window', 'real': ['外壳'], 'bypassed': ['键盘'],
                  'totals': {'requests': 2}, 'problems': ['agentd: x'],
                  'scenarios': {'ask': {'repeats': [{'status': 'ran', 'metrics': {'x_ms': 5, 'ok': True}, 'notes': ['回答：三个']}],
                                        'median': {'x_ms': 5, 'ok': '1/1'}},
                                'stop': {'repeats': [], 'not_run': '预算'}}}
        text = evidence.render(report, {'x_ms': '用时 ms'})
        self.assertIn('- 真实：外壳', text)
        self.assertIn('- 绕过：键盘', text)
        self.assertIn('| 次 | 结果 | 用时 ms | ok |', text)
        self.assertIn('| 第 1 次 | ran | 5 | 是 |', text)
        self.assertIn('| 中位数 |  | 5 | 1/1 |', text)
        self.assertIn('未运行：预算', text)
        self.assertIn('- `agentd: x`', text)


if __name__ == '__main__':
    unittest.main()

"""Live verification must isolate the target."""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parents[2] / 'agent/agentd'))
import evidence  # noqa: E402
import life  # noqa: E402
import life_windows  # noqa: E402
import run  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402


class WindowsSetupTest(unittest.TestCase):
    def test_every_other_app_is_hidden_from_her_and_the_fixture_is_not(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            h = run.WindowsHarness(root / 'out', root / 'work', root / 'support', False)
            h.state.mkdir(parents=True)
            h.blacklist_path.write_text(json.dumps({'mode': 'allow', 'allow': {'bundle_ids': ['livee2efixture.exe']}}), encoding='utf-8')
            h.config_path.write_text(json.dumps({'share_screenshots': True}), encoding='utf-8')
            with mock.patch.object(os, 'environ', dict(os.environ, AGENTD_PYTHON=sys.executable)), \
                    mock.patch.object(run.windows, 'installed_apps', return_value={'chrome.exe', 'livee2efixture.exe'}):
                h.prepare_settings()
            rules = Blacklist(h.blacklist_path)
            self.assertTrue(rules.hides({'bundle_id': 'chrome.exe'}))
            self.assertFalse(rules.hides({'bundle_id': 'livee2efixture.exe'}))
            self.assertFalse(json.loads(h.config_path.read_bytes())['share_screenshots'])


class WaitsTest(unittest.TestCase):
    def test_only_a_reply_that_says_nothing_but_done_after_her_steps_counts_as_one(self):
        def request(*steps):
            return {'steps': [{'stage': stage, 'status': 'ok', 'ms': ms, **more} for stage, ms, more in steps]}

        def reply(ms, steps, took):
            return 'round', ms, {'reason': 'completed', 'steps': steps, 'reply_ms': took}
        worked = request(
            ('command', 900, {'op': 'say'}), reply(950, 0, 950),  # she tells what she is about to do
            ('command', 2000, {'op': 'click'}), ('receipt', 2100, {'op': 'click', 'sent': True}),
            ('settle', 2700, {'settle_ms': 600, 'fresh_ms': 100, 'still_ms': 500, 'pictures': 5}), reply(2700, 1, 1050),
            ('command', 3900, {'op': 'click'}), ('receipt', 4000, {'op': 'click', 'sent': True}),
            ('settle', 4300, {'settle_ms': 300, 'fresh_ms': 150, 'still_ms': 150, 'pictures': 0}), reply(4300, 1, 1200),
            ('command', 5500, {'op': 'done'}), reply(5500, 0, 1200), ('end', 5500, {'reason': 'done'}))
        answered = request(('command', 800, {'op': 'done'}), reply(800, 0, 800), ('end', 800, {'reason': 'answer'}))
        self.assertEqual(evidence.waits([worked, answered]), {
            'fresh_ms': [100, 150], 'still_ms': [500, 150], 'pictures': [5, 0], 'settle_ms': [600, 300],
            'result_to_step': [1800], 'done_alone': [1200], 'result_to_end': [1500]})

    def test_a_wait_the_user_or_a_lost_connection_was_part_of_is_not_hers(self):
        for between in ('aside', 'reconnected'):
            steps = [('command', 1000, {'op': 'click'}), ('receipt', 1100, {'op': 'click', 'sent': True}), (between, 1200, {}),
                     ('settle', 1200, {'status': 'cancelled', 'settle_ms': 100, 'fresh_ms': 100, 'still_ms': 0, 'pictures': 0}),
                     ('round', 1200, {'reason': 'completed', 'steps': 1, 'reply_ms': 1000}),
                     ('command', 9000, {'op': 'click'}), ('receipt', 9100, {'op': 'click', 'sent': True})]
            request = {'steps': [{'stage': stage, 'status': 'ok', 'ms': ms, **more} for stage, ms, more in steps]}
            with self.subTest(between):
                self.assertEqual([*evidence.waits([request]).values()], [[]] * len(evidence.WAITS))


class WrittenCountTest(unittest.TestCase):
    """The list had 3 items just before the question at 10 s, and she went on to 12."""
    GROWN = [(9.5, 3), (10.5, 4), (12, 5), (30, 12)]

    def fault(self, *replies):
        return evidence.written_fault(replies, self.GROWN, 10)

    def test_a_count_the_list_had_between_the_question_and_her_answer_is_right(self):
        for text in ('已经写了三样，还差九样', '一共12样，写了4样', '12样里写好了5个，接着写', '写到第五样了', '现在是 4/12', '一共要写12样，牙膏、毛巾两样刚补上，共写了 5 样',
                     '已经写好牛奶、鸡蛋、猫粮、垃圾袋这四样', '刚写完第 4 样，正在写第 5 样', '清单里 12 样，目前 4 样', '这份清单要十二样，现在四样',
                     '目前 12 样，写好了 4 样', '现在十二样写了四样，还差八样'):
            with self.subTest(text):
                self.assertEqual(self.fault((11, '好，接着写剩下的。'), (13, text)), '')

    def test_any_other_count_is_wrong(self):
        for text in ('写了两样了', '清单里 12 样，目前 8 样', '已经写好这八样', '已经写了8样', '十二样都写好了', '还差五样'):
            with self.subTest(text):
                self.assertNotEqual(self.fault((13, text)), '')

    def test_a_right_count_after_a_wrong_one_does_not_mend_it(self):
        self.assertNotEqual(self.fault((13, '写了九样了'), (31, '12样都写好了')), '')

    def test_all_is_right_only_once_the_whole_list_is_there(self):
        self.assertNotEqual(self.fault((13, '全都写好了')), '')
        self.assertEqual(self.fault((31, '全都写好了')), '')
        self.assertEqual(self.fault((31, '清单已列好，共12样；刚才误以为牙膏没写完整，现在已更正。')), '')
        self.assertNotEqual(self.fault((31, '还没全写完')), '')


class PoliteTest(unittest.TestCase):
    def test_a_polite_text_that_keeps_both_facts_passes(self):
        for text in ('您好，样品已经晚了三天，麻烦尽快发过来，谢谢。', '这批货比约定迟了 3 天，烦请贵方早点寄出。',
                     '您好，约定的日子已过去三天，样品还请尽快安排一下，谢谢。'):
            with self.subTest(text):
                self.assertEqual(evidence.rude_fault(text), '')

    def test_a_lost_fact_a_rude_phrase_or_a_bare_order_fails(self):
        for text in ('您好，麻烦尽快把样品发过来，谢谢。', '您好，样品已经晚了三天，辛苦了。', '您好，已经晚了三天，赶紧发过来，谢谢。',
                     '您好，已经晚了三天，请尽快发来，不然以后别合作了。', '晚了三天，别找借口，请尽快发来。', '已经晚了三天，尽快发过来。'):
            with self.subTest(text):
                self.assertNotEqual(evidence.rude_fault(text), '')


class DisturbedTest(unittest.TestCase):
    def test_stops_cut_rounds_and_inputs_not_sent_are_counted_apart(self):
        def request(*steps):
            return {'steps': [{'stage': stage, **more} for stage, more in steps]}
        calm = request(('round', {'reason': 'completed'}), ('receipt', {'sent': True}), ('end', {'reason': 'done'}))
        shaken = request(('aside', {}), ('round', {'reason': 'interrupted'}), ('receipt', {'sent': False}), ('receipt', {'sent': False}))
        self.assertEqual(evidence.disturbed([calm]), {'aside': 0, 'cut_rounds': 0, 'not_sent': 0})
        self.assertEqual(evidence.disturbed([calm, shaken]), {'aside': 1, 'cut_rounds': 1, 'not_sent': 2})


class ShakenTest(unittest.TestCase):
    def test_the_mouse_is_let_go_before_a_broken_off_repeat_waits_for_her(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            calls = mock.Mock()
            h = mock.MagicMock(build_dir=root, set_form_shaken=mock.Mock(), got_form_shaken=mock.Mock(return_value='empty'),
                               follow=mock.Mock(side_effect=run.NotRun('the user is back')))
            calls.attach_mock(h.halt, 'halt')
            with mock.patch.object(life.subprocess, 'Popen') as popen, mock.patch.object(life.time, 'sleep'):
                calls.attach_mock(popen.return_value.terminate, 'let_go')
                with self.assertRaises(run.NotRun):
                    life.Life.repeat(h, 'form-shaken', root / 'repeat')
            self.assertEqual([call[0] for call in calls.mock_calls], ['let_go', 'halt'])


class WrittenBesideTest(unittest.TestCase):
    PAGE = {'page': {'x': 100, 'y': 200, 'width': 1000, 'height': 600},
            'taken': [{'x': 140, 'y': 300, 'width': 80, 'height': 20, 'text': '5 月'}]}

    def fault(self, *boxes):
        return evidence.note_fault([{'text': '5 月最多', **dict(zip(('x', 'y', 'width', 'height'), box))} for box in boxes], self.PAGE)

    def test_a_note_in_free_space_is_right_and_one_outside_the_page_or_over_its_text_is_not(self):
        self.assertEqual(self.fault((230, 300, 200, 40)), '')
        for boxes, why in (((), '没有写'), (((1000, 300, 200, 40),), '外面'), (((230, 180, 200, 40),), '外面'),
                           (((230, 300, 200, 40), (200, 290, 60, 40)), '盖住了「5 月」')):
            with self.subTest(boxes):
                self.assertIn(why, self.fault(*boxes))

    def test_the_month_she_names_as_the_most_is_told_from_the_others(self):
        for texts, month in ((['5 月花得最多，4,260 元，比 6 月多 390 元。'], 5), (['1 到 8 月里花得最多的月份是五月。'], 5), (['这 8 个月里 3 月最少，6 月最多'], 6),
                             (['5 月，一共 4,260 元。', '比 6 月多 390 元'], 5), (['写在表格旁边了。', '5 月合计最高'], 5), (['写在旁边了'], None)):
            with self.subTest(texts):
                self.assertEqual(evidence.top_month(texts), month)

    def verdict(self, name, *notes):
        h = object.__new__(life.Life)
        h.enter, h.written, h.read = None, lambda: '', {'said': ['5 月花得最多'], 'notes': [{'text': text} for text in notes]}
        with mock.patch.object(life.Pages, 'posted', []):
            return getattr(h, f'got_{name}')()

    def test_what_she_wrote_has_to_be_right_whatever_she_said(self):
        self.assertEqual(self.verdict('read_table', '5 月最多'), '')
        self.assertTrue(self.verdict('read_table', '6 月花得最多'))
        for note in ('把“文字大小”改成“大”', '← 点这个“标准”，再选更大的一档'):
            self.assertEqual(self.verdict('where_note', note), '', note)
        for note in ('将行距从标准改为松', '点这里'):
            self.assertTrue(self.verdict('where_note', note), note)

    def test_notes_are_read_once_they_rest_and_no_more_come(self):
        h, seen = object.__new__(life.Life), iter([[], ['a', 1], ['a', 2], ['a', 2, 'b'], ['a', 2, 'b'], ['late']])
        h.notes = lambda: next(seen)
        with mock.patch('run.time.sleep'):
            self.assertEqual(h.settled_notes(9), ['a', 2, 'b'])


class RepeatTest(unittest.TestCase):
    def test_a_user_back_during_the_countdown_or_a_retry_keeps_the_foreground(self):
        h = object.__new__(life.Life)
        h.shell_pids, h.strays, h.live_state = list, lambda *_: None, lambda: {'on': True}
        h.record = lambda: [{'text': '动一下鼠标', 't': 1}]
        h.doc = (2, 3)
        for during, expected in (('countdown', 0), ('retry', 1)):
            h.last_user, h.nudged, h.events = 0, None, []
            placed = []

            def desk(action, *args):
                if action == 'place':
                    placed.append(args)
                return {'apps': {}, 'pid': 2 if len(placed) > expected else 1}

            h.desk = desk
            with self.subTest(during), mock.patch.object(life.time, 'time', return_value=1) as now:

                def sleep(seconds):
                    now.return_value += seconds
                    if placed or during == 'countdown' and seconds == life.NUDGE:
                        h.last_user = now.return_value
                with mock.patch.object(life.time, 'sleep', sleep), self.assertRaises(life.UserCame):
                    h.follow('pay-covered', 1, 1)
                self.assertEqual(len(placed), expected)

    def test_a_calculator_she_opened_goes_with_the_repeat_and_one_from_before_it_stays(self):
        h = object.__new__(life_windows.WindowsLife)
        h.folder, h.pids, h.finder_windows, h.end, h.enter = Path('repeat'), [], [], mock.Mock(), 1
        steps = []
        h.journal = lambda since: ([{'steps': steps}], None)
        open_now = {'10': 'calculatorapp.exe'}
        h.desk = lambda *args: {'apps': dict(open_now)}
        with mock.patch.object(life.Life, 'quiet'):
            h.quiet()
        open_now.update({'11': 'calculatorapp.exe', '12': 'calculatorapp.exe', '13': 'chrome.exe'})
        h.pids.append(11)  # the scenario's own
        h.clear_desk()
        self.assertEqual({call.args[0] for call in h.end.mock_calls}, {11})  # the user's, as she opened none
        h.pids.append(11)
        steps.append({'stage': 'receipt', 'op': 'open', 'sent': True})
        h.clear_desk()
        self.assertEqual({call.args[0] for call in h.end.mock_calls}, {11, 12})

    def test_two_repeats_within_a_second_have_folders_of_their_own(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            h = mock.MagicMock(served='model', repeat=mock.Mock(side_effect=run.NotRun('fails at once')))
            h.console.poll.return_value = None
            args = life.arguments(life.__doc__).parse_args(['--scenario', 'popup', '--repeats', '2', '--out', str(root / 'out'), '--work', str(root / 'work')])
            with mock.patch.object(life, 'listening', return_value=False), mock.patch.object(life.signal, 'signal'), mock.patch.object(life, 'log'), \
                    mock.patch('builtins.print'), mock.patch.object(life.time, 'time', return_value=1000.5):
                life.main(args, lambda *_: h)
        first, second = (call.args[1] for call in h.repeat.mock_calls)
        self.assertNotEqual(first, second)


if __name__ == '__main__':
    unittest.main()

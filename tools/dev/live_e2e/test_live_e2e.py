"""The live end-to-end run's pure parts: log and journal parsing, read-back checks and the report's maths, and the
Windows run's setup and host script."""
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import evidence  # noqa: E402
import windows  # noqa: E402

HOST_RUNNER = HERE.parents[2] / 'private/remote/winhost.py'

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

    def test_request_timings_name_the_route_and_agentds_intervals(self):
        timings = {'send_to_first_token': 300.5, 'request_to_first_token': 410.2, 'submit_to_first_action': 520.0,
                   'submit_to_verified': 700.1, 'submit_to_first_frame': 0.5}
        routed = evidence.turns([step('a', 0, 'input'), step('a', 420, 'route', mode='act', by='model', route_ms=412),
                                 step('a', 900, 'end', timings_ms=timings),
                                 step('a', 1500, 'playback')])[0]
        self.assertEqual(evidence.request_timings(routed),
                         {'route_by': 'model', 'route_ms': 412, 'send_to_first_token': 300.5, 'request_to_first_token': 410.2,
                          'submit_to_first_action': 520.0, 'submit_to_verified': 700.1, 'submit_to_playback': 1500})
        local = evidence.turns([step('b', 0, 'input'), step('b', 5, 'route', mode='ask', by='local'),
                                step('b', 800, 'end', timings_ms={'submit_to_playback': 650.3}),
                                step('b', 900, 'playback', 'failed')])[0]
        self.assertEqual((evidence.request_timings(local)['route_by'], evidence.request_timings(local)['route_ms']), ('local', None))
        self.assertEqual(evidence.request_timings(local)['submit_to_playback'], 650.3)
        silent = evidence.turns([step('c', 0, 'input'), step('c', 800, 'end'), step('c', 900, 'playback', 'failed')])[0]
        self.assertEqual(evidence.request_timings(silent), dict.fromkeys(evidence.TIMING_KEYS))
        self.assertEqual(evidence.request_timings(None), dict.fromkeys(evidence.TIMING_KEYS))

    def test_the_request_typed_at_a_time(self):
        out = evidence.turns([step('a', 0, 'input'), step('b', 0, 'input')])
        out[1]['started'] = out[0]['started'] + 4
        self.assertIs(evidence.request_at(out, out[0]['started'] + 3.5), out[1])
        self.assertIsNone(evidence.request_at(out, out[0]['started'] + 9))


class ReadBackTest(unittest.TestCase):
    TREE = {'windows': [{'title': 'Live E2E Fixture', 'controls': [
        {'role': 'AXButton', 'subrole': 'AXCloseButton'}, {'role': 'AXButton', 'subrole': 'AXMinimizeButton'},
        {'role': 'AXStaticText', 'value': 'Step 4 of 12'}, {'role': 'AXButton', 'title': 'Back'},
        {'role': 'AXButton', 'title': 'Next'}, {'role': 'AXButton', 'title': 'Reset'}, {'role': 'AXTextField', 'value': ''}]}]}

    def test_yield_read_back(self):
        ledger = [{'t': 10 + n, 'event': 'press', 'button': 'Next'} for n in range(3)]
        ledger += [{'t': 12.5, 'event': 'poke'}, {'t': 13.2, 'event': 'press', 'button': 'Next'},
                   {'t': 15.25, 'event': 'press', 'button': 'Next'}, {'t': 16, 'event': 'press', 'button': 'Next'}]
        self.assertEqual(evidence.yielded(ledger, 9, 12.5, 6),
                         {'poke_to_resume_ms': 700, 'presses_while_yielding': 1, 'extra_presses': 1})
        self.assertEqual(evidence.yielded(ledger[:4], 9, 12.5, 12)['poke_to_resume_ms'], None)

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

    def test_answer_repeating_the_step_text_still_names_the_count(self):
        self.assertTrue(evidence.answer_matches('有三个按钮，当前 Step 1 of 12', 3))

    def test_chinese_numerals_read_as_a_whole_number(self):
        self.assertFalse(evidence.answer_matches('有十三个按钮', 3))
        self.assertTrue(evidence.answer_matches('有十三个按钮', 13))

    def test_the_step_a_reply_names(self):
        self.assertEqual(evidence.step_named('现在是第 4 步。'), 4)
        self.assertEqual(evidence.step_named('现在到第十二步了'), 12)
        self.assertEqual(evidence.step_named('窗口显示 Step 5 of 12'), 5)
        self.assertIsNone(evidence.step_named('我没动手。'))

    def asked(self, after_ask, reply_at, step):
        ledger = [{'t': 101 + n, 'event': 'press', 'button': 'Next'} for n in range(3)]
        ledger += [{'t': 104 + n, 'event': 'press', 'button': 'Next'} for n in range(after_ask)]
        record = [{'t': 103.6, 'text': '已收到', 'reply': False}, {'t': 103.8, 'text': '我来一直点 Next', 'reply': True},
                  {'t': reply_at, 'text': '现在是第 4 步。', 'reply': True}]
        return evidence.asked_while_acting(ledger, record, 100, 103.5, step, 12)

    def test_a_question_while_acting_that_lets_her_go_on(self):
        self.assertEqual(self.asked(8, 105.5, 12),
                         {'presses_after_ask': 8, 'ask_to_last_press_ms': 7500, 'ask_to_answer_ms': 2000,
                          'answer_after_acting': False, 'not_interrupted': True})

    def test_a_question_while_acting_that_stops_her(self):
        self.assertEqual(self.asked(0, 105.0, 4),
                         {'presses_after_ask': 0, 'ask_to_last_press_ms': None, 'ask_to_answer_ms': 1500,
                          'answer_after_acting': True, 'not_interrupted': False})
        self.assertIsNone(self.asked(0, 99, 4)['answer_after_acting'])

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


class TurnOverTest(unittest.TestCase):
    BUSY = ('发送中…',)
    RECORD = [{'t': 10.0, 'text': '发送中…', 'progress': True, 'review': False, 'manual': False, 'reply': False},
              {'t': 10.5, 'text': '正在选查询方式…', 'progress': True, 'review': False, 'manual': False, 'reply': False},
              {'t': 11.0, 'text': '核对操作和目标', 'progress': False, 'review': True, 'manual': False, 'reply': False}]

    def test_a_progress_notice_or_a_card_is_no_finished_turn(self):
        for phase in ('choosing', 'lookingUp', 'readingView', 'acting', 'transcribing', 'responding', 'waking', 'paused'):
            self.assertIsNone(evidence.turn_over({'on': True, 'phase': phase}, self.RECORD[:2], 9, self.BUSY), phase)
        self.assertEqual(evidence.turn_over({'on': True, 'phase': 'review', 'pending': 1}, self.RECORD, 9, self.BUSY), 'card')
        self.assertEqual(evidence.turn_over({'on': True, 'phase': 'manual', 'pending': 1}, self.RECORD, 9, self.BUSY), 'card')

    def test_over_needs_the_bars_result_after_the_request(self):
        self.assertEqual(evidence.turn_over({'on': True, 'phase': 'sharing'}, self.RECORD, 9, self.BUSY), 'quiet')
        answer = {'t': 12.0, 'text': '这个窗口里有 3 个按钮。', 'progress': False, 'review': False, 'manual': False, 'reply': True}
        self.assertEqual(evidence.turn_over({'on': True, 'phase': 'sharing'}, self.RECORD + [answer], 9, self.BUSY), 'over')
        self.assertEqual(evidence.turn_over({'on': True, 'phase': 'dormant', 'dormant': True}, [answer], 9, self.BUSY), 'over')
        self.assertEqual(evidence.turn_over({'on': True, 'phase': 'sharing'}, [answer], 13, self.BUSY), 'quiet')
        self.assertEqual(evidence.turn_over({'on': True, 'phase': 'waiting'}, [], None, self.BUSY), 'over')
        self.assertIsNone(evidence.turn_over({'on': True, 'phase': 'responding'}, [answer], 9, self.BUSY))

    def test_card_button_answers_as_the_user_who_asked(self):
        search = {'review': True, 'manual': False, 'summary': '仅本次在浏览器用 Google 搜索并核对共享画面？\n这个窗口里有几个按钮？'}
        click = {'review': True, 'manual': False, 'summary': 'Live E2E Fixture\n点击  Next'}
        self.assertEqual(evidence.card_button(search, True, 'Live E2E Fixture'), 'decline')
        self.assertEqual(evidence.card_button(click, False, 'Live E2E Fixture'), 'decline')
        self.assertEqual(evidence.card_button(click, True, 'Live E2E Fixture'), 'approve')
        self.assertEqual(evidence.card_button({'review': False, 'manual': True, 'summary': ''}, True, 'Live E2E Fixture'), 'dismiss')
        self.assertIsNone(evidence.card_button({'review': False, 'manual': False, 'summary': ''}, True, 'Live E2E Fixture'))


class ReportTest(unittest.TestCase):
    def test_usage_delta_restarts_with_a_new_session(self):
        before = {'_session': 's1', 'requests': 4, 'input_tokens': 100, 'model': 'm'}
        self.assertEqual(evidence.usage_delta(before, {'_session': 's1', 'requests': 6, 'input_tokens': 160, 'model': 'm'}),
                         {'requests': 2, 'input_tokens': 60})
        self.assertEqual(evidence.usage_delta(before, {'_session': 's2', 'requests': 1}), {'requests': 1})
        self.assertEqual(evidence.usage_delta(before, {}), {})

    def test_usage_delta_keeps_the_session_that_ended_mid_request(self):
        # An ended session's /live/state has no session_id but still carries its totals.
        before = {'_session': 'x', 'requests': 20}
        self.assertEqual(evidence.usage_delta(before, {'_session': None, 'requests': 21}), {'requests': 1})

    def test_bypassed_says_the_yield_click_is_synthesized_by_the_test_window(self):
        import run
        for bypassed, api in ((run.BYPASSED, 'CGEvent'), (run.WINDOWS_BYPASSED, 'SendInput')):
            self.assertIn('除「让开」场景外', bypassed[0])
            self.assertTrue(any('「让开」' in line and api in line for line in bypassed[1:]), api)

    def test_medians_and_rates(self):
        self.assertEqual(evidence.median([3, None, 1, 2]), 2)
        self.assertEqual(evidence.median([1, 2]), 1.5)
        self.assertIsNone(evidence.median([None]))
        repeats = [{'status': 'ran', 'metrics': {'x_ms': 100, 'ok': True}}, {'status': 'ran', 'metrics': {'x_ms': 300, 'ok': False}},
                   {'status': 'ran', 'metrics': {'x_ms': 200, 'ok': True}}, {'status': 'not run', 'metrics': {'x_ms': 1}}]
        self.assertEqual(evidence.summarize(repeats), {'x_ms': 200, 'ok': '2/3'})

    def test_a_named_metric_summarizes_as_counts(self):
        repeats = [{'status': 'ran', 'metrics': {'route_by': by}} for by in ('local', 'model', 'local', None)]
        self.assertEqual(evidence.summarize(repeats), {'route_by': 'local 2, model 1'})

    def speech_report(self, speech, played):
        repeats = [{'status': 'ran', 'metrics': {'submit_to_playback': value}} for value in played]
        return evidence.render({'started': 'now', 'commit': 'abc', 'real': [], 'bypassed': [], 'totals': {}, 'problems': [],
                                'speech': speech, 'scenarios': {'ask': {'repeats': repeats, 'median': {}}}}, {})

    def test_render_says_whether_she_had_a_voice(self):
        off = self.speech_report({'voice': None, 'character_voice': False, 'muted': False}, [None, None])
        self.assertIn('- 语音输出：关（agentd /diag/state 的 mouth_voice：voice=None，character_voice=False，muted=False）；'
                      '0/2 次请求有播放回执', off)
        on = self.speech_report({'voice': 'idle', 'character_voice': True, 'muted': False}, [None, 812.4])
        self.assertIn('- 语音输出：开（', on)
        self.assertIn('1/2 次请求有播放回执', on)
        self.assertIn('- 语音输出：不明（没读到', self.speech_report(None, []))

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
        self.assertNotIn('中止', text)
        self.assertNotIn('路由', text)

    def test_render_shows_an_aborted_run(self):
        report = {'started': 'now', 'commit': 'abc', 'real': [], 'bypassed': [], 'totals': {}, 'problems': [], 'scenarios': {},
                  'aborted': 'x'}
        self.assertIn('中止：x', evidence.render(report, {}))

    def test_render_counts_the_routers_requests(self):
        report = {'started': 'now', 'commit': 'abc', 'real': [], 'bypassed': [], 'problems': [], 'scenarios': {},
                  'totals': {'requests': 2, 'router_requests': 3, 'router_input_tokens': 40, 'router_output_tokens': 7}}
        text = evidence.render(report, {})
        self.assertIn('模型请求合计 5', text)
        self.assertIn('其中路由 3 次', text)
        self.assertIn('输入 token 40', text)
        self.assertIn('输出 token 7', text)


class BarMarkupTest(unittest.TestCase):
    def test_what_the_run_reads_is_in_the_bar(self):
        import re
        panel = (HERE.parents[2] / 'app/electron/src/main/stream/panel.ts').read_text(encoding='utf-8')
        markup = panel[panel.index('<body>'):panel.index('</body>')]
        run_text = (HERE / 'run.py').read_text(encoding='utf-8')
        self.assertIn("document.querySelector('main>span[role=status]')", run_text)
        self.assertRegex(markup, r'<main><b role="img"></b><span role="status"></span>')
        for name in re.findall(r"querySelector\('#(\w+)'\)", run_text):
            self.assertIn(f'id="{name}"', markup, name)
        self.assertIn('textarea id="request"', markup)


class WindowsSetupTest(unittest.TestCase):
    ROOT, SUPPORT = 'D:\\Build\\t\\src', 'D:\\Build\\shared\\live-e2e-support'

    def test_config_keeps_the_users_settings_and_sets_the_runs(self):
        existing = {'live_provider': 'other', 'plugins': {'screen_live': False, 'voice': True}, 'guide_seen': ['home'],
                    'voice_provider': 'gsv_api'}
        config = windows.config(existing, self.ROOT, self.SUPPORT, 'D:\\py\\python.exe', 48790, 'mini')
        self.assertEqual((config['live_provider'], config['live_scope'], config['voice_provider']), ('mini', 'window', 'gsv_api'))
        self.assertEqual(config['plugins'], {'voice': True, 'screen_live': True, 'screen_reading': True, 'computer_use': True,
                                             'screen_awareness': True})
        self.assertEqual(config['guide_seen'], ['home', 'live_consent'])
        self.assertEqual(config['ui_language'], 'zh-Hans')
        self.assertEqual(config['agentd_state_dir'], self.SUPPORT + '\\agentd')
        self.assertEqual(config['agentd_dir'], self.ROOT + '\\agent\\agentd')
        self.assertEqual(config['character_catalog'], self.ROOT + '\\agent\\agentd\\tests\\fixtures\\characters\\current.json')
        self.assertFalse(config['share_screenshots'])
        again = windows.config(config, self.ROOT, self.SUPPORT, 'D:\\py\\python.exe', 48790, 'mini')
        self.assertEqual(again['guide_seen'], ['home', 'live_consent'])

    def test_allow_list_has_only_the_fixture(self):
        rules = windows.allow_only_fixture({'schema': 1, 'mode': 'deny', 'bundle_ids': ['x'],
                                            'allow': {'bundle_ids': ['chrome.exe'], 'app_names': ['A'], 'domains': ['a.com']}})
        self.assertEqual(rules['allow'], {'bundle_ids': ['livee2efixture.exe'], 'app_names': [], 'domains': []})
        self.assertEqual((rules['mode'], rules['bundle_ids']), ('allow', ['x']))
        self.assertEqual(windows.allow_only_fixture(None)['schema'], 1)

    def test_shell_command(self):
        command = windows.shell_command(self.ROOT, self.SUPPORT + '\\config.json', 48797, 20)
        self.assertEqual(command[:4], [self.ROOT + '\\app\\electron\\node_modules\\electron\\dist\\electron.exe',
                                       self.ROOT + '\\app\\electron', '--config', self.SUPPORT + '\\config.json'])
        self.assertIn('--remote-debugging-port=48797', command)
        self.assertIn('--open-desktop-command=ring@20', command)
        self.assertIn('--no-push-to-talk', command)
        self.assertNotIn('--no-attention', command)

    def test_build_command_quotes_paths(self):
        line = windows.build_command("D:\\a b\\fixture.cs", "D:\\o'k\\LiveE2EFixture.exe")
        self.assertIn("-LiteralPath 'D:\\a b\\fixture.cs'", line)
        self.assertIn("-OutputAssembly 'D:\\o''k\\LiveE2EFixture.exe'", line)
        self.assertIn('-OutputType WindowsApplication', line)

    def test_person_present_leaves_out_the_runs_own_input(self):
        self.assertTrue(windows.person_present(5, 1000, 0))
        self.assertFalse(windows.person_present(61, 1000, 0))
        self.assertFalse(windows.person_present(5, 1000, 996))
        self.assertTrue(windows.person_present(5, 1000, 994))
        self.assertTrue(windows.person_present(None, 1000, 0))

    def test_fixture_state_reads_back_as_a_tree(self):
        tree = windows.tree({'title': 'Live E2E Fixture', 'buttons': ['Back', 'Next', 'Reset'], 'text': 'Step 4 of 12',
                             'notes': '', 'step': 4, 'total': 12})
        self.assertEqual(evidence.step_of(tree), (4, 12))
        self.assertEqual(evidence.content_buttons(tree, 'Live E2E Fixture'), ['Back', 'Next', 'Reset'])
        self.assertEqual(windows.tree(None), {'windows': []})


@unittest.skipUnless(HOST_RUNNER.is_file(), 'needs the Windows build-host runner')
class WindowsHostScriptTest(unittest.TestCase):
    HOST = {'ssh': 'h', 'root': 'D:\\Build', 'deny': ['D:\\Build\\denied'],
            'tools': {'python': 'D:\\Build\\tools\\py\\python.exe', 'node': 'D:\\Build\\tools\\node', 'git': 'E:\\Git\\cmd\\git.exe'}}

    @classmethod
    def setUpClass(cls):
        import winrun
        cls.winrun = winrun

    def test_run_lines(self):
        lines = self.winrun.run_lines(self.HOST, 'live-e2e', {'names': ['a.lock'], 'key': 'abc'}, 'open', 2, 600)
        text = '\n'.join(lines)
        self.assertIn('set "AGENTD_PYTHON=D:\\Build\\shared\\agentd-python-abc\\python.exe"', text)
        self.assertIn('if exist "D:\\Build\\live-e2e\\e2e-out\\" rmdir /s /q "D:\\Build\\live-e2e\\e2e-out"', text)
        run_line = next(line for line in lines if 'run.py' in line)
        self.assertEqual(run_line, '"D:\\Build\\tools\\py\\python.exe" -I -X utf8 tools\\dev\\live_e2e\\run.py --scenario open --repeats 2 '
                                   '--out "D:\\Build\\live-e2e\\e2e-out" --work "D:\\Build\\live-e2e\\e2e-work" '
                                   '--support "D:\\Build\\shared\\live-e2e-support" --wait-for-key 600')
        self.assertIn('set "PATH=E:\\Git\\cmd;%PATH%"', lines)
        self.assertEqual(lines[-3:-1], ['echo exit=%RC%', 'ping -n 3 127.0.0.1 >nul'])
        web, dist = 'D:\\Build\\live-e2e\\out\\web', 'D:\\Build\\live-e2e\\src\\web\\dist'
        guards = [f'if not exist "{web}\\" (echo winrun: build --target web first & exit /b 1)',
                  f'if exist "{dist}\\" (echo winrun: cannot clear {dist} & exit /b 1)',
                  f'xcopy /e /i /q /y "{web}" "{dist}" >nul || (echo winrun: web copy failed & exit /b 1)']
        at = [lines.index(line) for line in guards]
        self.assertEqual(at, sorted(at))
        self.assertLess(at[-1], lines.index(run_line))
        self.assertNotIn('--wait-for-key', '\n'.join(self.winrun.run_lines(self.HOST, 'live-e2e', {'names': [], 'key': 'k'},
                                                                         'all', 1, 0)))

    def test_session_counts_the_fixture_as_left(self):
        lines = self.winrun.session_lines(self.HOST, 'live-e2e', 'D:\\Build\\.winhost\\x.bat', 900)
        self.assertIn("'LiveE2EFixture.exe'", lines[-2])
        self.assertIn('-TimeoutSec 900', '\n'.join(lines))
        self.assertTrue(lines[-1].startswith('exit /b'))

    def test_summary(self):
        report = {'aborted': None, 'totals': {'requests': 3},
                  'scenarios': {'open': {'repeats': [{'status': 'ran'}, {'status': 'not run'}]}, 'ask': {'not_run': '没有密钥'}}}
        self.assertEqual(self.winrun.summary(report), {'aborted': None, 'requests': 3,
                                                       'scenarios': {'open': ['ran', 'not run'], 'ask': '没有密钥'}})

    def test_a_failed_fetch_reports_no_earlier_runs_results(self):
        import contextlib
        import io
        import json
        import subprocess
        import tempfile
        from unittest import mock
        with tempfile.TemporaryDirectory() as tmp:
            config, out = Path(tmp, 'host.json'), Path(tmp, 'out')
            config.write_text(json.dumps(self.HOST), encoding='utf-8')
            (out / 'e2e-out').mkdir(parents=True)
            (out / 'e2e-out' / 'report.json').write_text(json.dumps(
                {'totals': {'requests': 4}, 'scenarios': {'open': {'repeats': [{'status': 'ran'}]}}}), encoding='utf-8')
            host = self.winrun.winhost
            printed = io.StringIO()
            with mock.patch.object(host, 'agentd_locks', return_value={'names': [], 'key': 'k'}), \
                    mock.patch.object(host, 'upload', return_value=(0, '', 'D:\\Build\\.winhost\\x.bat')), \
                    mock.patch.object(host, 'remote', return_value=(0, 'exit=0\nleft=0\nleft_tasks=0\n')), \
                    mock.patch.object(host, 'run', return_value=subprocess.CompletedProcess([], 1, '', 'lost')), \
                    contextlib.redirect_stdout(printed):
                code = self.winrun.main(['--host-config', str(config), '--scenario', 'open', '--out', str(out)])
        result = json.loads(printed.getvalue().splitlines()[-1])
        self.assertEqual(code, 1)
        self.assertFalse(result['ok'])
        self.assertNotIn('scenarios', result)
        self.assertIsNone(result['fetched'])


if __name__ == '__main__':
    unittest.main()

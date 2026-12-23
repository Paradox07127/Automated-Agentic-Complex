"""The main and side sessions' prompts and turn context, built through controller.prepare."""
import json
from pathlib import Path
import sys
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402,F401
from test_character_agent_runtime import FakeSession, chat  # noqa: E402


class TurnContextTests(unittest.TestCase):
    def setUp(self):
        from test_character_agent_semantic import SemanticTests
        self.fixture = SemanticTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.addCleanup(self.fixture.tearDown)
        self.server, self.c, self.db = self.fixture.server, self.fixture.c, self.fixture.db
        self.sessions = self.fixture.sessions
        self.fixture.script = chat
        def factory(definitions):
            session = FakeSession(self.fixture.script)
            self.sessions.append(session)
            return session
        self.c.session_factory_override = factory
        self.index = 0

    def prepare(self, text, **trace):
        self.index += 1
        answer = self.c.prepare('turn-' + str(self.index), text, threading.Event(),
                                self.server.turn_generation, 'text', {'remember': True, 'reset': -1, **trace})
        self.assertIsNone(answer.error)
        return answer

    def ask_then_chat(self, session, prompt, options):
        if len(session.calls) == 1:
            yield from session.use(options, 'ask_user', {'questions': [
                {'id': 'use', 'question': '报告用途？'}, {'id': 'when', 'question': '截止哪天？'}]})
            return
        yield from chat(session, prompt, options)

    def test_a_question_whose_card_is_hidden_with_the_personal_agent_off_is_not_said_to_be_open(self):
        from infra import plugins
        self.fixture.script = self.ask_then_chat
        self.prepare('整理费用，先询问用途')
        self.fixture.script = chat
        with patch.dict(plugins.resolved, {'personal_agent': False}):
            self.prepare('换个话题')
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertNotIn('报告用途？', prompt)
        self.assertNotIn('Your open questions', prompt)
        self.prepare('再换一个')
        self.assertIn('Your open questions to the user: "报告用途？"', self.sessions[-1].calls[-1]['prompt'])

    def test_runtime_directives_stay_outside_observed_context_and_telemetry_is_stripped(self):
        from character.proactive_log import ProactiveLog
        self.server.proactive_log = ProactiveLog(self.db)
        self.server.proactive_log.shown('l1', 'line', 'comment', None, '要我把周报发给你吗', None, None, 1.0)
        self.fixture.script = self.ask_then_chat
        self.prepare('整理费用，先询问用途')
        self.server.speech = SimpleNamespace(interrupted=lambda: 'prev-line', language=None,
                                             engine=SimpleNamespace(provider='gsv_remote'))
        self.server.attention = SimpleNamespace(
            idle_s=lambda: 0, summary=lambda *a: {'active_s': 0, 'items': []}, afk_runs=lambda *a: [], clock=lambda: 1000.0,
            latest_selection=lambda: None, current_page=lambda: None, recent_page=lambda: None)
        observed = {
            'available': True, 'character_id': 'aster', 'processing_character_id': 'aster',
            'tasks': [{'id': 'hyp-0123', 'revision': 2, 'confidence': 0.3, 'title': '打包 1.1.3', 'objective': '打包 1.1.3',
                       'state': 'waiting', 'current_step': '等待签名', 'next_steps': ['核对产物', '推送', '发版'],
                       'evidence': [{'observation_id': 'obs-1', 'quote': '签名中'}], 'unresolved': ['产物路径未知']}],
            'observed_facts': [{'text': '终端显示签名中', 'evidence': [{'observation_id': 'obs-1', 'quote': '签名中'}]}],
            'uncertainties': ['是否已推送'],
            'current_sources': [{'id': 'obs-1', 'origin': 'native_ax', 'revision': 'r9', 'total_chars': 9,
                                 'metadata': {'app': 'Terminal', 'title': 'zsh', 'pid': 7}, 'preview': '签名中\n  请稍候',
                                 'preview_complete': True}],
            'queue': {'by_origin': {}, 'oldest_pending_age_seconds': 0, 'all_characters': {'aster': 0},
                      'exact_replay_aliases': 3, 'expired_fresh': 2, 'batch_source_limit': 12, 'batch_char_budget': 40000},
        }
        with patch.object(self.c.observations, 'context', lambda: observed), \
                patch.object(self.server, 'activity', lambda: {
                    'activity': 'idle', 'confidence': 0.8, 'subject': None, 'facts': [],
                    'mode': 'relaxing', 'state': 'idle', 'thread': None,
                    'on_mind': {'text': '发版脚本', 'source': 'search', 'ts': 700.0},
                    'blocker': None, 'now': None, 'corrected': False,
                }):
            self.index += 1
            answer = self.c.prepare('turn-' + str(self.index), '语音消息', threading.Event(),
                                    self.server.turn_generation, 'voice',
                                    {'remember': True, 'reset': -1, 'reply_to': {'kind': 'line', 'id': 'l1'}})
            self.assertIsNone(answer.error)
        prompt = self.sessions[-1].calls[-1]['prompt']
        material, after = prompt.split('</observed_context>')
        for directive in ('The user cut off your last line', 'The user is relaxing',
                          'Your open questions listed in the material', 'Sent by voice',
                          'This message replies to your line'):
            self.assertNotIn(directive, material)
            self.assertIn(directive, after)
        self.assertIn('; recently typed: "发版脚本" (a search box, 5 min ago)', material)
        for quoted in ('"报告用途？"', '要我把周报发给你吗'):  # stored text is material, never a directive
            self.assertIn(quoted, material)
            self.assertNotIn(quoted, after)
        for telemetry in ('next_cursor', 'material_is_instruction', 'memory_storage_paused', 'profile_kind',
                          'exact_replay_aliases', 'expired_fresh', 'batch_source_limit', 'batch_char_budget',
                          'all_characters', 'processing_character_id'):
            self.assertNotIn(telemetry, prompt)
        self.assertIn('- 打包 1.1.3 [waiting] now: 等待签名; next: 核对产物; 推送\n'
                      'Seen:\n- 终端显示签名中\nWindows now:\n- Terminal — zsh: 签名中 请稍候 (id obs-1)', material)  # observation_read takes it
        for checked in ('hyp-0123', '0.3', '产物路径未知', '是否已推送', '"quote"', 'r9', 'pid'):
            self.assertNotIn(checked, material)
        self.assertNotIn('Your last turn of your body', prompt)

    def test_replying_to_a_line_the_user_cut_off_quotes_only_what_was_heard(self):
        self.server.history.record(turn_id='cut-line', source='text', character_id='aster', persona_revision='v1',
                                   user_text='讲讲', reply='前半句听到了。后半句没念出来。', raw_reply='前半句听到了。',
                                   state='interrupted', started_at=time.time())
        self.prepare('接着说', reply_to={'kind': 'line', 'id': 'cut-line'})
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertIn('Your line the user is replying to: "前半句听到了。"', prompt)
        self.assertNotIn('后半句没念出来', prompt)

    def test_observed_windows_kept_before_masking_pass_the_current_egress(self):
        # Stored while sensitive-text masking was off: the frames hold the raw address and phone.
        observed = {'available': True, 'tasks': [{'id': 'hyp-1', 'title': '回复 alice@example.com', 'state': 'waiting',
                                                  'current_step': '起草'}],
                    'observed_facts': [{'text': '邮件来自 alice@example.com'}],
                    'current_sources': [{'id': 'obs-1', 'origin': 'native_ax', 'metadata': {'app': 'Mail', 'title': '收件箱'},
                                         'preview': '回电 13812345678，周五交稿', 'preview_complete': True}]}
        with patch.object(self.c.observations, 'context', lambda: observed):
            self.prepare('帮我看看')
        prompt = self.sessions[-1].calls[-1]['prompt']
        for raw in ('alice@example.com', '13812345678'):
            self.assertNotIn(raw, prompt)
        self.assertIn('- 回复 [已遮蔽:邮箱] [waiting] now: 起草', prompt)
        self.assertIn('- Mail — 收件箱: 回电 [已遮蔽:电话]，周五交稿 (id obs-1)', prompt)

    def test_the_users_preferences_and_her_lore_topics_sit_in_the_system_prompt_unchanged_between_turns(self):
        self.server.memory.add('先给结论，再给表格。', 'asserted_by_user', kind='preference')
        topic = self.server.mouth.lore.entries[0]['keys'][0]
        def read_lore(session, prompt, options):
            yield from session.use(options, 'lore_read', {'topic': topic})
            yield from session.use(options, 'lore_read', {'topic': '没有这个话题'})
            yield from chat(session, prompt, options)
        self.fixture.script = read_lore
        self.prepare('你好')
        first = self.sessions[-1].calls[-1]
        self.prepare('再见')
        second = self.sessions[-1].calls[-1]
        self.assertEqual(first['system_prompt'], second['system_prompt'])
        self.assertIn('\nWhat you know about the user (their own stated preferences and agreements; follow the agreements):'
                      '\n- 先给结论，再给表格。\nTopics of your own past and world', first['system_prompt'])
        self.assertIn('\n- ' + topic + '\n', first['system_prompt'])
        self.assertNotIn('先给结论', first['prompt'])
        [(_, _, found), (_, _, missing)] = self.sessions[-1].responses[-2:]
        self.assertEqual(found, {'text': self.server.mouth.lore.entries[0]['text']})
        self.assertEqual(missing['error'], 'unknown_topic')
        self.assertIn(topic, missing['topics'])

    def test_only_a_voice_that_rewrites_english_asks_her_for_reply_language_words(self):
        terms = 'prefer words of the reply language to English abbreviations and terms, and '
        rest = ('Your lines are also read aloud, so write them as speech: {}use no Markdown, code or emoji in them; a name or'
                ' file name the user needs stays as it is.')
        for provider, muted, asked in ((None, False, False), ('breeze_cpp', False, False), ('gsv_cpp', False, True),
                                       ('gsv_cpp', True, False), ('breeze_api', False, False), ('openai_speech', False, True)):
            with self.subTest(provider=provider, muted=muted):
                self.server.speech = provider and SimpleNamespace(interrupted=lambda: None, language=None,
                                                                  engine=SimpleNamespace(provider=provider))
                self.server.muted = muted
                self.prepare('你好')
                self.assertIn(rest.format(terms if asked else ''), self.sessions[-1].calls[-1]['system_prompt'])

    def waiting_card(self, run_id, title, character_id=None):
        """A run of character_id (hers by default) waiting on an approval card titled title until the test ends."""
        done = threading.Event()
        character_id = character_id or self.server.character
        def wait():
            try:
                self.c.interactions.approve(run_id, {'source': 'claude', 'title': title},
                                            valid=lambda: not done.is_set(), character_id=character_id)
            except ValueError:
                pass
        worker = threading.Thread(target=wait)
        worker.start()
        self.addCleanup(worker.join, 5)
        self.addCleanup(done.set)
        for _ in range(100):
            if any(card['request_id'] for card in self.c.interactions.list()
                   if card['kind'] == 'approval' and card['state'] == 'pending' and card['run_id'] == run_id):
                return
            time.sleep(.01)
        self.fail('no card')

    def test_another_characters_waiting_approval_is_not_named_as_her_work(self):
        self.waiting_card('their-run', 'Write: notes.md', character_id='someone-else')
        self.prepare('你卡在哪了')
        self.assertNotIn('Your work waits', self.sessions[-1].calls[-1]['prompt'])
        self.assertEqual([card['title'] for card in self.c.interactions.pending_approvals('someone-else')],
                         ['Write: notes.md'])

    def test_a_temporary_conversation_is_not_told_of_her_waiting_approval(self):
        self.waiting_card('own-run', 'Bash: npm test -- --ci')
        self.prepare('你卡在哪了', remember=False)
        self.assertNotIn('Your work waits', self.sessions[-1].calls[-1]['prompt'])

    def test_a_plug_in_action_line_is_offered_no_tool_and_names_its_action(self):
        offered, factory = [], self.c.session_factory_override
        self.c.session_factory_override = lambda definitions: offered.append(definitions) or factory(definitions)
        self.prepare('翻译截图', remember=False, surface='plugin:alice.translate.go', plugin='alice.translate.go')
        self.assertEqual(offered[-1], [])
        self.assertIn("\nSent from: the user's plug-in action alice.translate.go\n", self.sessions[-1].calls[-1]['prompt'])

    def test_quote_is_data_in_this_turn_only_and_passes_egress(self):
        self.prepare('这段什么意思', quote={'text': '周报发给 alice@example.com，电话 13812345678', 'app': '备忘录'})
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertIn('\nQuoted selection (from 备忘录): "周报发给 [已遮蔽:邮箱]，电话 [已遮蔽:电话]"', prompt)
        self.assertNotIn('alice@example.com', prompt); self.assertNotIn('13812345678', prompt)
        self.prepare('再说说', quote={'text': '第二段', 'app': None})
        self.assertIn('(from an unknown app): "第二段"', self.sessions[-1].calls[-1]['prompt'])
        self.prepare('今天天气怎么样')
        self.assertNotIn('Quoted selection', self.sessions[-1].calls[-1]['prompt'])

    def test_a_windows_control_snapshot_is_data_in_this_turn_only_and_passes_egress(self):
        controls = 'app com.apple.mail | window 4 | snapshot s1\n1 window 收件箱\n\t2 button 发送给 alice@example.com'
        self.prepare('这个怎么弄', controls=controls)
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertIn("\nThe user's window, just read as its controls (the number that starts a line is that line's number):\n"
                      'app com.apple.mail | window 4 | snapshot s1\n1 window 收件箱\n\t2 button 发送给 [已遮蔽:邮箱]', prompt)
        self.prepare('好')
        self.assertNotIn('just read as its controls', self.sessions[-1].calls[-1]['prompt'])

    def test_tool_selection_uses_only_the_request_and_existing_user_grants(self):
        from infra import plugins
        self.server.computer_control = object()
        with patch.dict(plugins.resolved, computer_use=True, screen_live=True), \
                patch("tool_gateway.computer_toolset.available", return_value=("act", "guide")):
            self.prepare("请批量处理 CSV 并核对总数", controls="1 button 点击确认")
            self.assertIn("workspace command", self.sessions[-1].calls[-1]["prompt"])
            self.prepare("点击工具栏的居中按钮")
            self.assertIn("identified control directly", self.sessions[-1].calls[-1]["prompt"])
            self.prepare("在桌面上标注两组差异")
            self.assertNotIn("desktop_live", self.sessions[-1].calls[-1]["system_prompt"])
            self.assertIn("start or return", self.sessions[-1].calls[-1]["prompt"])

    def test_history_turns_redact_pii_without_dropping_turns(self):
        self.server.mouth.history = [
            [{'role': 'user', 'content': '联系我 private@example.com'}, {'role': 'assistant', 'content': '记下了，联系 private@example.com'}],
            [{'role': 'user', 'content': '今天天气不错'}, {'role': 'assistant', 'content': '是啊。'}]]
        stored = json.loads(json.dumps(self.server.mouth.history))
        self.prepare('第一轮')
        sent = self.sessions[-1].calls[-1]['history']
        self.assertIn('private@example.com', sent[0][0]['content'])
        self.assertNotIn('private@example.com', sent[0][1]['content'])
        self.assertIn('今天天气不错', json.dumps(sent, ensure_ascii=False))
        self.assertEqual(len(sent), 2)
        self.assertEqual(self.server.mouth.history, stored)

    def test_side_and_unremembered_runs_start_the_harness_without_its_own_tools(self):
        with patch.object(self.c, '_session_factory', wraps=self.c._session_factory) as factory:
            self.prepare('普通对话')
            self.prepare('临时对话', remember=False)
            self.c.prepare('side-turn', '旁路对话', threading.Event(), self.server.turn_generation, 'text',
                           {'remember': True, 'reset': -1}, side=True)
            self.c.prepare('tap-turn', '', threading.Event(), self.server.turn_generation, 'tap',
                           {'remember': True, 'reset': -1})
            self.join_warm()
            self.prepare('又一次普通对话')
        # The tap's line, then the session warmed for her next line.
        self.assertEqual([call.kwargs.get('native_tools', True) for call in factory.call_args_list],
                         [True, False, False, False, False, True])

    def join_warm(self):
        for thread in threading.enumerate():
            if thread.name == 'embodied-warm':
                thread.join(5)

    def tap(self, line_id):
        answer = self.c.prepare(line_id, '', threading.Event(), self.server.turn_generation, 'tap',
                                {'remember': True, 'reset': -1})
        self.assertIsNone(answer.error)
        return answer

    def assert_a_new_resident_session_after(self, invalidate):
        # Pi drops an earlier turn's material itself, so her lines keep one session there.
        self.c.configure({'backend': 'pi', 'runtime_source': 'bundled'})
        self.tap('tap-1')
        self.tap('tap-2')
        self.assertEqual(len(self.sessions), 1)
        invalidate()
        self.tap('tap-3')
        self.assertEqual([len(session.calls) for session in self.sessions], [2, 1])

    def test_cleared_history_ends_the_resident_session(self):
        self.assert_a_new_resident_session_after(self.c.forget)

    def test_another_conversation_ends_the_resident_session(self):
        def switch():
            self.server.history.conversations.create()
            self.c.delivered(self.server.mouth.history, 'turn-in-b')
        self.assert_a_new_resident_session_after(switch)

    def test_her_lines_on_a_kernel_that_keeps_old_material_each_take_a_new_warmed_session(self):
        self.server.mouth.history = [[{'role': 'user', 'content': '在吗'}, {'role': 'assistant', 'content': '在。'}]]
        self.tap('tap-1')
        self.join_warm()
        first, warmed = self.sessions
        self.assertEqual((first.closed > 0, warmed.prewarmed, warmed.calls), (True, 1, []))
        self.tap('tap-2')
        self.join_warm()
        self.assertEqual([len(session.calls) for session in self.sessions], [1, 1, 0])
        call = warmed.calls[0]
        self.assertEqual(call['history'][0][0]['content'], '在吗')
        self.assertNotIn('Turns this session has not seen', call['prompt'])

    def test_the_openings_of_her_event_lines_pass_egress(self):
        from brain.persona import cue
        self.server.mouth.history = [[{'role': 'user', 'content': cue('back', '管理员 came back.', 'Welcome them back.')},
                                      {'role': 'assistant', 'content': 'token=42，测试还开着。'}]]
        answer = self.c.prepare('opening-1', cue('back', '管理员 came back.', 'Welcome them back.'), threading.Event(),
                                self.server.turn_generation, 'proactive', {'remember': True, 'reset': -1})
        self.assertIsNone(answer.error)
        tail = [s for s in self.sessions if s.calls][-1].calls[-1]['prompt'].split('</observed_context>', 1)[1]
        self.assertNotIn('token=42', tail)
        self.assertIn('Your last lines on an event opened with: "token=[已', tail)

    def test_history_keeps_the_users_own_phone_and_masks_her_retelling(self):
        self.server.mouth.history = [
            [{'role': 'user', 'content': '我的电话是 13812345678'},
             {'role': 'assistant', 'content': '屏幕上那个号码是 13987654321'}]]
        self.prepare('记住了吗')
        [[user, assistant]] = self.sessions[-1].calls[-1]['history']
        self.assertEqual(user['content'], '我的电话是 13812345678')
        self.assertEqual(assistant['content'], '屏幕上那个号码是 [已遮蔽:电话]')


if __name__ == '__main__': unittest.main()

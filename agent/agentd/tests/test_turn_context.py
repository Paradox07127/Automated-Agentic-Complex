"""The main and side sessions' prompts and turn context, built through controller.prepare."""
import json
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402,F401
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.timeline import Timeline  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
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
        self.c.engine.session_factory_override = factory
        self.index = 0

    def prepare(self, text, **trace):
        self.index += 1
        answer = self.c.prepare('turn-' + str(self.index), text, threading.Event(),
                                self.server.turn_generation, 'text', {'remember': True, 'reset': -1, **trace})
        self.assertIsNone(answer.error)
        return answer

    def timeline(self, *records):
        """The server's timeline holding records, each (seconds back, kind, app, title, fields)."""
        now, root = time.time(), Path(self.fixture.tmp.name)
        lists = Blacklist(support.deny_blacklist(root / 'blacklist.json'))
        self.server.timeline = timeline = Timeline(root / 'timeline.sqlite', lists, clock=lambda: now)
        self.addCleanup(timeline.close)
        timeline.ingest([{'ts': now - ago, 'kind': kind, 'app': app, 'bundle_id': 'x.' + app, 'pid': 1, 'window_id': 2,
                          'window_title': title, 'url_host': None, 'target': None, 'keys': None, 'text': None, 'tree': None,
                          **fields} for ago, kind, app, title, fields in records])
        return timeline

    def test_what_was_done_since_the_last_summary_is_told_without_a_model_call_and_as_the_switches_allow(self):
        tree = {'mode': 'screen_text', 'text': '回电 13812345678，周五交稿'}
        timeline = self.timeline((1300, 'window', 'Old', '旧窗口', {}), (2, 'window', 'Mail', '收件箱', {}),
                                 (1, 'text_input', 'Mail', '收件箱', {'text': '写给 alice@example.com'}),
                                 (1, 'selection', 'Mail', '收件箱', {'text': '选中的字'}),
                                 (1, 'screen_text', 'Mail', '收件箱', {'tree': tree}))
        [earlier, *_] = timeline.segments()
        timeline.add_summary(earlier['segment'], '# 改完了旧窗口\n提交了 build.py', timeline.revision)
        off, epoch = dict.fromkeys(self.server.consent.snapshot()[0], False), self.server.consent.snapshot()[1]
        semantic = MagicMock(side_effect=AssertionError('no model call'))
        def prompt(**on):
            with patch.object(self.server.consent, 'snapshot', lambda: ({**off, 'window_text': True, **on}, epoch)), \
                    patch.object(self.c.semantic, 'run', semantic):
                self.prepare('我刚才在忙什么')
            return self.sessions[-1].calls[-1]['prompt']
        shared = prompt(page_text=True, typed_text=True)
        self.assertIn('# 改完了旧窗口\n提交了 build.py\nSince then:\n', shared)
        for text in ('window "收件箱"', 'typed: "写给 [已遮蔽:邮箱]"', 'selected "选中的字"', '回电 [已遮蔽:电话]，周五交稿'):
            self.assertIn(text, shared)
        self.assertNotIn('旧窗口"', shared)  # the summary covers it
        for on, gone in (({'page_text': True}, '写给'), ({'typed_text': True}, '选中的字')):
            with self.subTest(on=on):
                self.assertNotIn(gone, prompt(**on))
        with patch.object(self.server, 'observation_paused', lambda: True):
            self.assertNotIn('改完了旧窗口', prompt(page_text=True, typed_text=True))
        self.server.character_since = time.time()
        told = prompt(page_text=True, typed_text=True)  # another character was there when it was done
        self.assertNotIn('改完了旧窗口', told)
        self.assertNotIn('收件箱', told)

    def test_an_observed_task_passes_the_current_egress(self):
        # Stored while sensitive-text masking was off.
        observed = [{'id': 'hyp-1', 'title': '回复 alice@example.com', 'state': 'waiting', 'progress': '起草', 'next_step': ''}]
        with patch.object(self.c.observations, 'tasks', lambda: observed):
            self.prepare('帮我看看')
        self.assertIn('- 回复 [已遮蔽:邮箱] [waiting] 起草', self.sessions[-1].calls[-1]['prompt'])

    def test_the_page_read_before_is_named_in_any_language_and_read_only_when_asked_for(self):
        self.server.share_page_text = True
        now, root = time.time(), Path(self.fixture.tmp.name)
        lists = Blacklist(support.deny_blacklist(root / 'pages.json'))
        self.server.attention = attention = AttentionStore(root / 'attention.sqlite', lists)
        self.addCleanup(attention.close)
        for at, host, title, text in ((now - 60, 'a.test', 'First', 'the first text'), (now - 1, 'b.test', 'Second', 'the second text')):
            for kind in ('heartbeat', 'page'):
                attention.ingest_browser({'type': kind, 'ts': at, 'url_host': host, 'title': title, 'text': text, 'browser_session': 's', 'tab_id': 1})
        def prompt(said):
            self.prepare(said)
            return self.sessions[-1].calls[-1]['prompt']
        read = lambda: self.c.knowledge().call('knowledge_read', {'source': 'observations', 'id': ident})  # noqa: E731
        for said in ('what did that page say', '前のページは何だっけ', '那个网页呢'):
            text = prompt(said)
            self.assertIn('"First" (a.test)', text)
            self.assertNotIn('the first text', text)
        ident = text.split('id page:')[1].split()[0]
        ident = 'page:' + ident
        self.assertIn('the first text', json.dumps(read()))
        with patch.object(attention, 'clock', lambda: now + 3 * 3600):  # a task that read it may go on after a late answer
            self.assertNotIn('"First"', prompt('and later'))
            self.assertIn('the first text', json.dumps(read()))
        with patch.object(self.server, 'observation_paused', lambda: True):
            self.assertNotIn('"First"', prompt('again'))
            self.assertNotIn('the first text', json.dumps(read()))
        self.server.share_page_text = False
        self.assertNotIn('the first text', json.dumps(read()))
        self.server.share_page_text = True
        lists.add('domains', 'a.test')
        self.assertNotIn('"First"', prompt('and now'))
        self.assertNotIn('the first text', json.dumps(read()))

    def test_the_front_windows_text_is_whole_and_once(self):
        body = '预算第一段。' + '数' * 3500
        front = {'app': 'Mail', 'title': '收件箱', 'text': body}
        capture = MagicMock(window_text=lambda: front, view=lambda: None, observations_snapshot=lambda: [])
        with patch.object(self.server, 'capture', capture):
            self.prepare('帮我看看')
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertIn(body[:3000], prompt)
        self.assertEqual((prompt.count('预算第一段'), prompt.count('收件箱')), (1, 1))

    def test_a_voice_that_reads_english_is_not_asked_to_avoid_it(self):
        for provider, avoided in (("openai_speech", False), ("breeze_cpp", False), ("gsv_cpp", True)):
            with self.subTest(provider=provider), \
                    patch.object(self.server, 'speech', SpeechRelay(
                        None, 1, 'voice', 'zh', engine=lambda _: SimpleNamespace(provider=provider))):
                self.prepare('你好')
                self.assertEqual('to English abbreviations' in self.sessions[-1].calls[-1]['system_prompt'], avoided)

    def test_another_window_or_a_new_preference_keeps_the_cached_prompt_and_a_forgotten_one_leaves_it(self):
        def turn(index):
            with patch.object(self.server, 'recent_screen', lambda: f'窗口{index}'):
                self.prepare('你好')
            call = self.sessions[-1].calls[-1]
            self.assertIn(f'窗口{index}', call['prompt'])
            return call
        first = turn(1)
        fact = self.server.memory.add('先给结论', 'asserted_by_user', kind='preference')
        added, later = turn(2), turn(3)
        self.assertEqual([len(session.calls) for session in self.sessions], [3])
        self.assertEqual({call['system_prompt'] for call in (first, added, later)}, {first['system_prompt']})
        self.assertIn('follow the agreements):\n- 先给结论\n</turn_directives>', added['prompt'])
        self.assertNotIn('先给结论', later['prompt'])
        self.server.memory.delete(fact)
        self.assertNotIn('先给结论', json.dumps(turn(4), default=str, ensure_ascii=False))
        self.assertEqual([len(session.calls) for session in self.sessions], [3, 1])

    def test_a_preference_added_on_the_way_outlives_the_kernel_process_that_heard_it(self):
        self.prepare('你好')
        self.server.memory.add('先给结论', 'asserted_by_user', kind='preference')
        self.prepare('第二句')
        self.sessions[-1].running = False
        self.prepare('第三句')
        self.assertIn('- 先给结论', self.sessions[-1].calls[-1]['system_prompt'])

    def test_a_plug_in_action_line_is_offered_no_tool_and_names_its_action(self):
        offered, factory = [], self.c.engine.session_factory_override
        self.c.engine.session_factory_override = lambda definitions: offered.append(definitions) or factory(definitions)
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
        self.prepare('接着说', quote={'text': '第三段', 'app': '备忘录'},
                     reply_to={'kind': 'turn', 'id': 'turn-1', 'speaker': 'user', 'text': '这段什么意思'})
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertIn('\nEarlier conversation (quoted reply): {"speaker": "user", "text": "这段什么意思"}', prompt)
        self.assertIn('\nQuoted selection (from 备忘录): "第三段"', prompt)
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
            self.c.delivered('turn-in-b')
        self.assert_a_new_resident_session_after(switch)

    def said(self, user, reply):
        self.server.history.record(turn_id='earlier', source='text', character_id=self.server.character, persona_revision='1',
                                   user_text=user, reply=reply, state='completed', started_at=0)

    def test_the_openings_of_her_event_lines_pass_egress(self):
        from brain.persona import cue
        self.said(cue('back', '管理员 came back.', 'Welcome them back.'), 'token=42，测试还开着。')
        answer = self.c.prepare('opening-1', cue('back', '管理员 came back.', 'Welcome them back.'), threading.Event(),
                                self.server.turn_generation, 'proactive', {'remember': True, 'reset': -1})
        self.assertIsNone(answer.error)
        tail = [s for s in self.sessions if s.calls][-1].calls[-1]['prompt'].split('</observed_context>', 1)[1]
        self.assertNotIn('token=42', tail)
        self.assertIn('Your last lines on an event opened with: "token=[已', tail)

    def test_history_keeps_the_users_own_phone_and_masks_her_retelling(self):
        self.said('我的电话是 13812345678', '屏幕上那个号码是 13987654321')
        self.prepare('记住了吗')
        [[user, assistant]] = self.sessions[-1].calls[-1]['history']
        self.assertEqual(user['content'], '我的电话是 13812345678')
        self.assertEqual(assistant['content'], '屏幕上那个号码是 [已遮蔽:电话]')


if __name__ == '__main__': unittest.main()

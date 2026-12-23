"""The main and side sessions' prompts and turn context, built through controller.prepare."""
import json
from pathlib import Path
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402,F401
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
                                self.server.turn_generation, 'text', {'remember': True, 'history': -1, **trace})
        self.assertIsNone(answer.error)
        return answer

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

    def test_the_front_windows_text_is_whole_and_once_when_observation_also_holds_the_window(self):
        body = '预算第一段。' + '数' * 3500
        front = {'app': 'Mail', 'title': '收件箱', 'text': body}
        observed = {'available': True, 'current_sources': [
            {'id': 'obs-1', 'origin': 'native_ax', 'metadata': {'app': 'Mail', 'title': '收件箱'}, 'preview': body[:1200],
             'total_chars': len(body)},
            {'id': 'obs-2', 'origin': 'native_ax', 'metadata': {'app': 'Notes', 'title': '清单'}, 'preview': '买牛奶'}]}
        capture = MagicMock(window_text=lambda: front, view=lambda: None, observations_snapshot=lambda: [])
        with patch.object(self.c.observations, 'context', lambda: observed), patch.object(self.server, 'capture', capture):
            self.prepare('帮我看看')
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertIn(body[:3000], prompt)
        self.assertEqual((prompt.count('预算第一段'), prompt.count('收件箱')), (1, 1))
        self.assertIn('- Notes — 清单: 买牛奶 (id obs-2)', prompt)

    def test_a_voice_that_reads_english_is_not_asked_to_avoid_it(self):
        for provider, avoided in (("openai_speech", False), ("breeze_cpp", False), ("gsv_cpp", True)):
            with self.subTest(provider=provider), \
                    patch.object(self.server, 'speech', SpeechRelay(
                        None, 1, 'voice', 'zh', engine=lambda _: SimpleNamespace(provider=provider))):
                self.prepare('你好')
                self.assertEqual('to English abbreviations' in self.sessions[-1].calls[-1]['system_prompt'], avoided)

    def test_another_window_or_a_new_preference_keeps_the_cached_prompt_and_a_forgotten_one_leaves_it(self):
        def turn(index):
            window = {'id': f'obs-{index}', 'origin': 'native_ax', 'metadata': {'app': 'Mail', 'title': f'窗口{index}'},
                      'preview': '正文', 'preview_complete': True}
            with patch.object(self.c.observations, 'context', lambda: {'available': True, 'current_sources': [window]}):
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
                                {'remember': True, 'history': -1})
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
        self.assert_a_new_resident_session_after(self.server.clear_history)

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
                                self.server.turn_generation, 'proactive', {'remember': True, 'history': -1})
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

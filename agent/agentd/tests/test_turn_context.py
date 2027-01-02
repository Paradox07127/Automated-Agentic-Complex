"""The main and side sessions' prompts and turn context, built through controller.prepare."""
import json
from pathlib import Path
import sys
import time
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402,F401
from sessions.events import normalize_claude  # noqa: E402
from character_agent.runtime import PersonalAgentRuntime  # noqa: E402
from character_agent.services.knowledge import NOTED_NOTE  # noqa: E402
from character_agent.turn_context import rules  # noqa: E402
from daemon.line import Line  # noqa: E402
from character_agent.harness.transport import picture  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from test_character_agent_runtime import FakeSession, chat  # noqa: E402


class RulesTest(unittest.TestCase):
    def test_she_asks_in_words_only_where_no_card_will_and_is_never_told_not_to(self):
        for engine, asks in (('claude', ()), ('codex', ('ask', 'auto')), ('pi', ('auto',)), ('acp_agent', ('auto',))):
            for mode in ('ask', 'auto', 'all'):
                with self.subTest(engine, mode=mode):
                    told = rules(engine, mode, None)
                    self.assertEqual(('ask them, but for desktop_act' in told, 'do not ask' in told), (mode in asks, False))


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
        self.definitions = []
        def factory(definitions):
            session = FakeSession(self.fixture.script)
            self.sessions.append(session); self.definitions.append(definitions)
            return session
        self.c.engine.session_factory_override = factory
        self.index = 0

    def test_changing_how_she_asks_replaces_the_cached_rules_without_losing_the_conversation(self):
        settings = Path(self.fixture.tmp.name) / "preferences.json"
        self.server.privacy_config = settings
        self.said("之前的消息", "我记得。")
        for n, enabled in enumerate((False, True, False)):
            settings.write_text(json.dumps({"persona_questions": enabled}), encoding="utf-8")
            self.prepare(f"消息{n}")
            call = self.sessions[-1].calls[-1]
            self.assertEqual("Skip extra confirmations" in call["system_prompt"], not enabled)
            self.assertEqual(call["history"][-1][0]["content"], "之前的消息")

    def test_stickers_that_cannot_be_read_leave_the_reply_as_it_is(self):
        for broken in (MagicMock(side_effect=ValueError('missing_or_escaping_file')), MagicMock(return_value=[{'name': 'wave'}])):
            with patch('character_library.Package.stickers', broken):
                self.prepare('你好')

    def prepare(self, text, look=None, source='text', **trace):
        self.index += 1
        self.asked = Line(self.server)
        answer = self.c.prepare('turn-' + str(self.index), text, self.asked,
                                self.server.turn_generation, source, {'remember': True, 'trace_generation': -1, **trace}, wait=look)
        self.assertIsNone(answer.error)
        return answer

    def timeline(self, *records):
        """The server's timeline holding records, each (seconds back, kind, app, title, fields)."""
        now, root = time.time(), Path(self.fixture.tmp.name)
        lists = Blacklist(root / 'blacklist.json')
        timeline = support.open_timeline(self, root / 'timeline.sqlite', lists, self.server, clock=lambda: now)
        timeline.ingest([{'ts': now - ago, 'kind': kind, 'app': app, 'bundle_id': 'x.' + app, 'pid': 1, 'window_id': 2,
                          'window_title': title, 'url_host': None, 'target': None, 'keys': None, 'text': None, 'tree': None,
                          **fields} for ago, kind, app, title, fields in records])
        return timeline

    def test_what_was_done_since_the_last_summary_is_told_without_a_model_call_and_as_the_switches_allow(self):
        tree = {'mode': 'window_text', 'text': '回电 13812345678，周五交稿'}
        timeline = self.timeline((1300, 'window', 'Old', '旧窗口', {}), (2, 'window', 'Mail', '收件箱', {}),
                                 (1, 'text_input', 'Mail', '收件箱', {'text': '写给 alice@example.com'}),
                                 (1, 'selection', 'Mail', '收件箱', {'text': '选中的字'}),
                                 (1, 'screen_text', 'Mail', '收件箱', {'tree': tree}))
        [earlier, *_] = timeline.segments()
        timeline.add_summary(earlier['segment'], '# 改完了旧窗口\n提交了 build.py', timeline.revision)
        self.server.share_screen_text = True
        off, epoch = dict.fromkeys(self.server.consent.snapshot()[0], False), self.server.consent.snapshot()[1]
        semantic = MagicMock(side_effect=AssertionError('no model call'))
        def prompt(**on):
            with patch.object(self.server.consent, 'snapshot', lambda: ({**off, **on}, epoch)), \
                    patch.object(self.c.semantic, 'run', semantic):
                self.prepare('我刚才在忙什么')
            return self.sessions[-1].calls[-1]['prompt']
        shared = prompt(window_text=True, typed_text=True)
        self.assertIn('# 改完了旧窗口\n提交了 build.py\nSince then:\n', shared)
        for text in ('window "收件箱"', 'typed: "写给 [已遮蔽:邮箱]"', 'selected "选中的字"', '回电 [已遮蔽:电话]，周五交稿'):
            self.assertIn(text, shared)
        self.assertNotIn('旧窗口"', shared)  # the summary covers it
        self.assertIn('sessions', self.asked.kinds)  # what of the live context it was given: a deletion of that cuts the line
        for on, gone in (({'window_text': True}, '写给'), ({'typed_text': True}, '选中的字')):
            with self.subTest(on=on):
                self.assertNotIn(gone, prompt(**on))
        with patch.object(self.server, 'observation_paused', lambda: True):
            self.assertNotIn('改完了旧窗口', prompt(window_text=True, typed_text=True))
        self.server.character_since = time.time()
        told = prompt(window_text=True, typed_text=True)  # another character was there when it was done
        self.assertNotIn('改完了旧窗口', told)
        self.assertNotIn('收件箱', told)

    def test_recent_screen_reuses_unchanged_records_only_until_they_age_out_or_change(self):
        s = self.server
        s.share_screen_text = s.share_typed_text = True
        timeline = self.timeline((3595, 'window', 'Mail', 'Inbox', {}), (10, 'window', 'Code', 'Editor', {}))
        now = timeline.clock()
        s.clock = lambda: now
        first = s.recent_screen()
        self.assertIn('Inbox', first)
        queries = []
        timeline.db.set_trace_callback(queries.append)
        now += 2
        self.assertEqual(s.recent_screen(), first)
        self.assertEqual(len(queries), 0)
        now += 4
        self.assertNotIn('Inbox', s.recent_screen())
        timeline.ingest([support.typed(now, 'draft')])
        self.assertIn('draft', s.recent_screen())
        timeline.blacklist.add('titles', 'server.py')
        self.assertNotIn('draft', s.recent_screen())
        segment = timeline.segments()[-1]['segment']
        self.assertTrue(timeline.add_summary(segment, 'Saved work', timeline.revision))
        self.assertIn('Saved work', s.recent_screen())
        s.summaries.clear()
        self.assertIn('Editor', s.recent_screen())
        timeline.clear()
        self.assertEqual(s.recent_screen(), '')

    def test_an_observed_task_passes_the_current_egress(self):
        # Stored while sensitive-text masking was off.
        observed = [{'id': 'hyp-1', 'title': '回复 alice@example.com', 'state': 'waiting', 'progress': '起草', 'next_step': ''}]
        with patch.object(self.c.observations, 'tasks', lambda: observed):
            self.prepare('帮我看看')
        self.assertIn('- 回复 [已遮蔽:邮箱] [waiting] 起草', self.sessions[-1].calls[-1]['prompt'])

    WINDOW = {'window_id': 2, 'app': 'Canvas', 'bundle_id': 'x.Canvas', 'title': 'Board'}
    PNG = b'\x89PNG\r\n\x1a\n\0\0\0\rIHDR' + (64).to_bytes(4, 'big') * 2

    def capture(self, described=None):
        """The server's capture with every sharing switch on and WINDOW in front. described: what the second model says of a
        picture; None: it must not be asked."""
        s = self.server
        s.share_screen_text = s.share_screenshots = True
        vision = MagicMock(describe=MagicMock(return_value=described, side_effect=None if described else AssertionError('asked')))
        s.capture = CaptureManager(s.feed, Blacklist(Path(self.fixture.tmp.name) / 'blacklist.json'), lambda: self.WINDOW,
                                   support.budget_store(self), share_text=True, vision=vision)
        s.capture.on_image = self.c.observations.ingest_image
        return vision.describe

    def look(self, text='这是什么', keep=True, **trace):
        """The call of a turn that waited for a picture of WINDOW."""
        _, asked = self.server.capture.look()
        self.server.capture.image(asked['request_id'], 2, self.PNG, keep=keep)
        self.prepare(text, look=asked['request_id'], **trace)
        return self.sessions[-1].calls[-1]

    def test_the_engine_that_answers_sees_the_window_she_is_asked_to_look_at_and_opens_it_again_later(self):
        self.capture()
        call = self.look()
        self.assertEqual(call['images'], [picture(self.PNG)])
        [ident] = {row[0] for row in self.server.frames.db.execute('SELECT id FROM observation_frames')}
        self.assertIn(f'just looked at: the picture of this message (observation {ident})', call['prompt'])
        self.assertIn('view', self.asked.kinds)
        def opens(session, prompt, options):
            result = yield from session.use(options, 'observation_image', {'observation_id': ident})
            self.assertEqual(result['content'], [{'type': 'image', **picture(self.PNG)}])
            yield from chat(session, prompt, options)
        self.sessions[-1].script = opens
        self.prepare('左上角呢')
        later = self.sessions[-1].calls[-1]
        self.assertFalse(later.get('images'))
        self.assertIn(f'a picture, observation {ident}', later['prompt'])
        with patch.object(self.server, 'observation_paused', lambda: True):
            self.sessions[-1].script = chat
            self.prepare('再看看')
            self.assertNotIn(ident, self.sessions[-1].calls[-1]['prompt'])

    def test_a_proactive_line_sees_only_a_still_shared_picture_without_asking_another_model(self):
        describe = self.capture()
        s = self.server

        def proactive():
            self.prepare('打个招呼', source='proactive')
            return self.sessions[-1].calls[-1]['images']

        self.look()
        self.assertEqual(proactive(), [picture(self.PNG)])
        with patch.object(FakeSession, 'takes_pictures', return_value=False):
            self.assertFalse(proactive())
        with patch.object(s, 'observation_paused', lambda: True):
            self.assertFalse(proactive())
        with patch.object(FakeSession, 'takes_pictures', lambda *_: s.capture.withdraw('paused') or True):
            self.assertFalse(proactive())
        self.assertFalse(proactive())
        self.look()
        s.frames.delete_hidden(lambda meta: meta['app'] == 'Canvas', ())
        self.assertFalse(proactive())
        self.look()
        s.capture.forget_view()
        self.assertFalse(proactive())
        self.look(keep=False)
        self.assertFalse(proactive())
        self.look()

        def paused(session, prompt, options):
            s.set_quiet_until(time.time() + 60)
            yield from chat(session, prompt, options)

        self.fixture.script = paused
        s.start_line('greeting', '打个招呼', source='proactive')
        support.until(self, lambda: not s._live_lines)
        self.assertEqual(self.sessions[-1].calls[-1]['images'], [picture(self.PNG)])
        self.assertFalse([e['data']['text_delta'] for e in s.feed.since(0) if e['event'] == 'line' and e['data']['text_delta']])
        describe.assert_not_called()

    def test_the_window_they_watch_is_looked_at_for_a_question_alone_and_no_other_picture_takes_its_place(self):
        self.capture()
        self.look()
        viewer = self.server.watch.viewer
        sent = lambda: next(call['images'] for session in self.sessions for call in session.calls if call['run_id'] == f'turn-{self.index}')  # noqa: E731
        with patch.object(viewer, 'watching', return_value=True), patch.object(viewer, 'show', return_value='now') as show:
            self.prepare('打个招呼', source='proactive')
            self.assertEqual((sent(), show.call_count), ([picture(self.PNG)], 0))
            self.prepare('他是谁')
            self.assertEqual((sent(), show.call_count), ([{'mimeType': 'image/jpeg', 'data': 'now'}], 1))
        with patch.object(viewer, 'watching', side_effect=(True, False)):  # it ends while the engine starts
            self.prepare('他是谁')
        self.assertFalse(sent())

    def test_title_deletion_removes_the_picture_of_the_new_document(self):
        self.capture()
        capture, frames = self.server.capture, self.server.frames
        editor = {'window_id': 2, 'app': 'Code', 'bundle_id': 'com.microsoft.VSCode'}
        for named in (False, True):
            with self.subTest(named=named):
                self.WINDOW = {**editor, 'title': 'payroll.py'}
                capture.text({**self.WINDOW, 'source': 'ax', 'text': 'x' * 300})
                notes = {**editor, 'title': 'notes.py'}
                self.WINDOW = None if named else notes
                _, asked = capture.look(2, 'image', named=notes) if named else capture.look()
                capture.image(asked['request_id'], 2, self.PNG)
                self.assertEqual(frames.db.execute('SELECT image FROM observation_frames').fetchall(), [(self.PNG,)])
                frames.delete_hidden(lambda meta: meta['title'] == 'notes.py', ())
                self.assertEqual(frames.db.execute('SELECT image FROM observation_frames').fetchall(), [])

    def test_a_model_without_picture_input_gets_the_description_by_the_other_model(self):
        describe, make = self.capture('画布上有三个方块'), self.c.engine.session_factory_override
        def text_only(definitions):
            session = make(definitions)
            session.pictures = False
            return session
        self.c.engine.session_factory_override = text_only
        call = self.look()
        self.assertFalse(call['images'])
        self.assertIn('just looked at: 画布上有三个方块', call['prompt'])
        self.prepare('左上角呢')
        self.assertIn('just looked at: 画布上有三个方块', self.sessions[-1].calls[-1]['prompt'])
        self.assertEqual(describe.call_count, 1)
        describe.side_effect = ValueError('model_unavailable')
        self.assertIn("Could not see the user's window this time (reason: vision_error)", self.look()['prompt'])

    def test_a_slow_capture_leaves_only_the_rest_of_the_wait_for_description(self):
        describe = self.capture('太晚了')
        s = self.server
        _, asked = s.capture.look()
        request = asked['request_id']
        with patch('daemon.line.time', wraps=time) as clock, patch('daemon.context.time', clock), \
                patch.object(FakeSession, 'takes_pictures', return_value=False):
            clock.monotonic.return_value = 0
            line = Line(s, 'turn', s.turn_generation, 'text', '看看窗口')
            line.trace = s._open_trace('turn', s.turn_generation, 'text', line.text)
            line.trace['conversation_id'] = s._active_conversation()

            def capture(seconds):
                clock.monotonic.return_value = 19
                s.capture.image(request, 2, self.PNG)

            def description(image, valid):
                clock.monotonic.return_value = 21
                return '太晚了' if valid() else None

            line.wait, describe.side_effect = capture, description
            line.run(wait=request)
        self.assertIn("Could not see the user's window this time (reason: timeout)", self.sessions[-1].calls[-1]['prompt'])

    def test_a_picture_looked_at_in_a_pause_is_of_that_turn_alone(self):
        self.capture()
        call = self.look(keep=False)
        self.assertEqual(call['images'], [picture(self.PNG)])
        self.assertIn('just looked at: the picture of this message.', call['prompt'])
        self.assertEqual(self.server.frames.db.execute('SELECT count(*) FROM observation_frames').fetchone(), (0,))
        self.prepare('左上角呢')
        later = self.sessions[-1].calls[-1]
        self.assertEqual((later.get('images') or [], 'just looked at' in later['prompt']), ([], False))

    def test_a_picture_taken_back_before_the_engine_got_it_never_reaches_it(self):
        self.capture()
        s = self.server
        changes = {'password field': lambda: (s.capture.secure_input(True), s.capture.secure_input(False)),
                   'excluded': lambda: s.capture.blacklist.add('app_names', 'Canvas'),
                   'deleted': lambda: s.capture.forget_since(0)}
        for name, change in changes.items():
            with self.subTest(name), patch.object(FakeSession, 'takes_pictures', lambda *_: change() or True):
                call = self.look()
                self.assertFalse(call['images'])
                self.assertIn("Could not see the user's window this time", call['prompt'])

    def test_a_session_that_saw_a_picture_ends_with_its_deletion_and_not_with_a_pause_or_its_age(self):
        self.capture()
        self.look()
        with patch.object(self.server, 'observation_paused', lambda: True):
            self.prepare('你好')
        self.assertEqual(len(self.sessions), 1)
        self.server.frames.delete_hidden(lambda meta: meta['app'] == 'Canvas', ())
        self.prepare('你好')
        self.assertEqual(len(self.sessions), 2)

    def test_the_front_windows_text_is_told_once_and_a_cut_one_names_the_record_that_has_the_rest(self):
        self.capture()
        timeline, short = self.timeline(), '0 window Board\n\t1 group (collapsed)\n\t\t2 static text, Value: 预算第一段。 (collapsed)'
        long = short + ''.join(f'\n\t{i} static text, Value: 第 {i} 行 (collapsed)' for i in range(100, 700))
        told = '\n'.join(('window Board', '预算第一段。', *(f'第 {i} 行' for i in range(100, 700))))
        def front(text, sent=True):
            self.server.capture.text({**self.WINDOW, 'text': text, 'source': 'ax', 'secure_input': False, 'request_id': None})
            if sent:
                record = {'ts': timeline.clock(), 'kind': 'preview', 'app': 'Canvas', 'bundle_id': 'x.Canvas', 'pid': 1, 'window_id': 2, 'window_title': 'Board',
                          'url_host': None, 'target': None, 'keys': None, 'text': None, 'tree': {'mode': 'window_text', 'text': text}}
                timeline.ingest([record], live=False)
                self.server.capture.recorded(2, text, timeline.recorded(record))
            self.prepare('帮我看看')
            return self.sessions[-1].calls[-1]['prompt']
        whole = front(short)
        self.assertEqual((whole.count('window Board\n预算第一段。'), 'knowledge_read' in whole.split('front window')[1].split('预算第一段。')[0]), (1, False))
        for _ in range(2):  # the second time the same text is not stored again
            cut = front(long)
            self.assertIn(told[:3000], cut)
            self.assertNotIn(told[:3001], cut)
            self.assertIn(f'the first 3000 of {len(told)} characters, knowledge_read of observation rec-2 has all of it', cut)
        self.assertEqual(self.c.observations.get('rec-2')['text'], long)
        other = front(long + '\n\t700 static text, Value: 又一段', sent=False)
        self.assertIn(f'the first 3000 of {len(told) + 4} characters): ', other)
        with patch.object(self.server, 'observation_paused', lambda: True):
            self.assertNotIn('rec-2', front(long))

    def test_a_voice_that_reads_english_is_not_asked_to_avoid_it(self):
        for provider, avoided in (("openai_speech", False), ("breeze_cpp", False), ("gsv_cpp", True)):
            with self.subTest(provider=provider), \
                    patch.object(self.server, 'speech', support.speech_relay(
                        None, 1, engine=lambda _: SimpleNamespace(provider=provider))):
                self.prepare('你好')
                call = self.sessions[-1].calls[-1]
                self.assertEqual('to English abbreviations' in call['system_prompt'] + call['prompt'], avoided)

    def test_another_language_or_her_mute_is_told_once_and_ends_no_session(self):
        card = self.server.characters.load_card(self.server.character)
        english = {**card, 'i18n': {'en': {'name': 'Aster-EN', 'tone_rules': ['Keep it dry.']}}}
        parts = {'name': 'You are Aster-EN;', 'tone': 'Keep it dry.', 'sounds': '(laugh)', 'words': 'prefer words of the reply language'}
        def said(text, provider='breeze_cpp', muted=False):
            relay = support.speech_relay(None, 1, engine=lambda _: SimpleNamespace(provider=provider))
            with patch.object(self.server, 'speech', relay), patch.object(self.server, 'muted', muted), \
                    patch('character_agent.turn_context.saved_switch', lambda *_: True):
                self.prepare(text)
            prompt = self.sessions[-1].calls[-1]['prompt']
            return prompt, [part for part, words in parts.items() if words in prompt]
        with patch.object(self.server.characters, 'load_card', lambda _: english):
            self.assertEqual(said('你好，今天怎么样')[1], [])
            prompt, told = said('Please tell me what you think of this.')
            self.assertEqual(told, ['name', 'tone', 'sounds'])
            self.assertIn('<reply_language>English</reply_language>', prompt)
            self.assertEqual(said('And what would you do about it?')[1], [])
            prompt, told = said('那我们还是说中文吧')
            self.assertEqual(told, [])
            self.assertIn('\n- ' + card['tone_rules'][0] + '\n', prompt)
            self.assertIn('[笑]', prompt)
            self.assertEqual(said('换个声音', 'gsv_cpp')[1], ['sounds', 'words'])  # told that no sound is voiced now
            self.assertIn('Your lines may use English abbreviations', said('静音了', 'gsv_cpp', True)[0])
            self.assertEqual([len(session.calls) for session in self.sessions], [6])
            self.sessions[-1].running = False  # a new one begins with the language and voice of its first turn
            self.assertEqual(said('Good morning, how are you?')[1], [])
        system = self.sessions[-1].calls[0]['system_prompt']
        for words in ('Aster-EN', 'Keep it dry.', '(laugh)'): self.assertIn(words, system)

    def test_work_that_begins_is_voiced_once_and_neither_it_nor_where_the_words_came_from_ends_the_session(self):
        card = self.server.characters.load_card(self.server.character)
        card = {**card, 'examples': [*card['examples'], {'user': 'run it', 'reply': 'WORK_REPLY', 'scene': 'work'}]}
        def told(text, working, surface='chat'):
            with patch('character_agent.turn_context.her_work', lambda *_: (['- scan'] if working else [], False, [])):
                self.prepare(text, surface=surface)
            return 'WORK_REPLY' in self.sessions[-1].calls[-1]['prompt']
        with patch.object(self.server.characters, 'load_card', lambda _: card), \
                patch('character_agent.turn_context._stickers', lambda _: [{'name': 'wave', 'means': 'hello'}]):
            self.assertEqual([told('你好', False), told('扫描一下', True), told('到哪了', True, 'quick_input')], [False, True, False])
            self.assertEqual([len(session.calls) for session in self.sessions], [3])
            self.assertNotIn('WORK_REPLY', self.sessions[-1].calls[0]['system_prompt'])
            self.sessions[-1].running = False
            self.assertFalse(told('继续', True))
        self.assertIn('WORK_REPLY', self.sessions[-1].calls[-1]['system_prompt'])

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

    def test_what_she_noted_herself_is_in_the_instructions_of_a_reply_and_of_a_line_of_hers(self):
        self.server.memory.add('平时用 Blender', 'inferred_hypothesis')
        self.server.memory.set_quiet(self.server.memory.add('不想聊工作', 'asserted_by_user'), True)
        self.prepare('你好')
        self.tap('tap-1')
        for call in (call for session in self.sessions for call in session.calls):
            self.assertIn(NOTED_NOTE + '\n- 平时用 Blender', call['system_prompt'])
            self.assertNotIn('不想聊工作', call['system_prompt'])

    def test_a_message_brings_an_earlier_episode_and_an_event_does_not(self):
        support.add_episode(self.server.episodes, 1000, 2000, '练吉他', '扫弦还不稳。')
        self.enterContext(patch.object(self.server, 'screen_text_allowed', lambda: True))
        for source, given in (('text', True), ('voice', True), ('proactive', False)):
            with self.subTest(source):
                self.prepare('上次的吉他', source=source)
                self.assertEqual('扫弦还不稳。' in self.sessions[-1].calls[-1]['prompt'], given)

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
        answer = self.c.prepare(line_id, '', Line(self.server), self.server.turn_generation, 'tap',
                                {'remember': True, 'trace_generation': -1})
        self.assertIsNone(answer.error)
        return answer

    def test_another_conversation_ends_the_resident_session(self):
        # Pi drops an earlier turn's material itself, so her lines keep one session there.
        self.c.configure({'backend': 'pi', 'runtime_source': 'bundled'})
        self.tap('tap-1')
        self.tap('tap-2')
        self.assertEqual(len(self.sessions), 1)
        topic = self.server.history.conversations.active
        self.fixture.source('Summarize the slides')
        self.server.history.conversations.create()
        self.fixture.source('Private journal entry', ident='journal')
        self.tap('tap-3')
        self.assertEqual([len(session.calls) for session in self.sessions], [2, 1])
        self.prepare('Report on the slides', source='proactive', conversation_id=topic)
        history = self.sessions[-1].calls[-1]['history']
        self.assertEqual([user['content'] for user, _ in history], ['Summarize the slides'])
        self.assertEqual(self.c._embodied_conversation, topic)

    def said(self, user, reply):
        self.server.history.record(turn_id='earlier', source='text', character_id=self.server.character, persona_revision='1',
                                   user_text=user, reply=reply, state='completed', started_at=0)

    def test_a_reply_cannot_quote_a_withheld_line_from_its_conversation_copy(self):
        now = time.time()
        for ident in ('shown', 'written'):
            self.server.history.record(turn_id=ident, source='proactive', character_id=self.server.character, persona_revision=None,
                                       user_text='', reply='report ' + ident, state='completed', started_at=now)
        self.server.proactive_log.shown('shown', 'line', 'work_report', None, 'report shown', None, None, now)
        self.server.forget_said()
        self.prepare('什么意思？', reply_to={'kind': 'line', 'id': 'shown'})
        self.assertNotIn('report shown', self.sessions[-1].calls[-1]['prompt'])
        self.prepare('什么意思？', reply_to={'kind': 'line', 'id': 'written'})
        self.assertIn('report written', self.sessions[-1].calls[-1]['prompt'])

    def test_no_engine_session_goes_on_that_read_the_users_coding_sessions_before_an_exclusion_or_a_pause(self):
        forget = lambda: None  # noqa: E731
        def reads(session, prompt, options):
            result = yield from session.use(options, 'coding_sessions', {})
            self.assertEqual(result, {'sessions': []})
            forget()
            yield from session.use(options, 'coding_sessions', {})
            yield from chat(session, prompt, options)
        self.enterContext(patch.object(self.server, 'external_session_activity_allowed', lambda: True))
        self.enterContext(patch('character_agent.services.coding_sessions.coding_sessions', lambda server: {}))
        self.server.share_agent_sessions = True
        pause = lambda: self.server.set_quiet_until(self.server.clock() + 60)  # noqa: E731
        for name, taken in (('exclusion', self.server.forget_said), ('pause', pause)):
            for when in ('after', 'during'):
                with self.subTest(name, when=when):
                    self.prepare('你好')
                    kept = self.sessions[-1]
                    kept.script, forget = reads, taken if when == 'during' else lambda: None
                    self.prepare('那个会话怎么样了')
                    kept.script = chat
                    if when == 'after':
                        self.prepare('好')
                        self.assertIs(self.sessions[-1], kept, 'one engine session goes on')
                        taken()
                    self.prepare('好')
                    self.assertIsNot(self.sessions[-1], kept)
                    self.server.set_quiet_until(None)
        kept = self.sessions[-1]
        pause()
        self.prepare('好')
        self.assertIs(self.sessions[-1], kept, 'that session had read none')

    def test_she_is_told_how_to_go_on_with_a_coding_session_only_where_she_can_hand_work_over(self):
        answers = []
        def reads(session, prompt, options):
            answers.append((yield from session.use(options, 'coding_sessions', {'id': 'claude:a'})))
            yield from chat(session, prompt, options)
        row = {'title': 'Fix the upload', 'agent': 'claude', 'folder': '/work', 'waiting_in': None, 'state': 'done', 'at': 0}
        for name, value in (('coding_sessions', {'claude:a': row}),
                            ('read_session', {'turn': {'asked': 'Fix it'}, 'steps': [], 'earlier': None})):
            self.enterContext(patch('character_agent.services.coding_sessions.' + name, lambda *_, value=value, **__: value))
        self.enterContext(patch.object(self.server, 'external_session_activity_allowed', lambda: True))
        self.server.share_agent_sessions, self.fixture.script = True, reads
        for on in (True, False):
            self.c.take_jobs(on)
            self.prepare('那个会话怎么样了')
            offered = 'work_start' in [definition['name'] for definition in self.definitions[-1]]
            self.assertEqual((offered, 'to_go_on' in answers[-1]), (on, on))

    def test_a_chat_turn_is_told_what_she_said_on_her_own_since_the_last_one(self):
        log, now = self.server.proactive_log, time.time()
        record = lambda ident, at, state='completed': self.server.history.record(turn_id=ident, source='text', character_id=self.server.character,  # noqa: E731
            persona_revision='1', user_text='嗯', reply='好', state=state, started_at=at)
        def told(text='什么意思？', **trace):
            self.prepare(text, **trace)
            return self.sessions[-1].calls[-1]['prompt']
        log.shown('t0', 'thought', 'comment', None, '早先那句', None, None, now - 300)
        record('earlier', now - 200)
        log.shown('l1', 'line', 'work_report', None, '报告那句', None, None, now - 100)
        log.shown('t1', 'thought', 'comment', None, '发给 alice@example.com 了吗', '要我看看吗？', '好', now - 90)
        log.shown('t2', 'thought', 'comment', None, '测试又红了', None, None, now - 80)
        prompt = told()
        self.assertIn('发给 [已遮蔽:邮箱] 了吗', prompt)
        self.assertIn('要我看看吗？', prompt)
        self.assertLess(prompt.index('了吗'), prompt.index('测试又红了'))
        for words in ('早先那句', '报告那句', 'alice@example.com'):
            self.assertNotIn(words, prompt)
        self.assertEqual(told(reply_to={'kind': 'thought', 'id': 't2'}).count('测试又红了'), 1)
        record('failed', now - 10, 'failed')  # the engine may not have heard it
        self.assertIn('测试又红了', told())
        self.server.character_since = now - 85  # another character said the first
        self.assertEqual(['了吗' in (prompt := told()), '测试又红了' in prompt], [False, True])
        kept = self.sessions[-1]
        told()
        self.assertIs(self.sessions[-1], kept, 'one engine session goes on')
        self.server.forget_said()
        self.assertNotIn('测试又红了', told())
        self.assertIsNot(self.sessions[-1], kept, 'that session had read it')
        self.assertNotIn('测试又红了', told(reply_to={'kind': 'thought', 'id': 't2'}))
        log.shown('t3', 'thought', 'comment', None, '还在下载', None, None, time.time())
        run = PersonalAgentRuntime.run

        def deleted_first(runtime, **kwargs):  # the user deletes between the words being put together and the engine getting them
            self.server.forget_said()
            return run(runtime, **kwargs)
        with patch.object(PersonalAgentRuntime, 'run', deleted_first):
            self.assertIn('还在下载', told())
        kept = self.sessions[-1]
        told()
        self.assertIsNot(self.sessions[-1], kept, 'nor does one that got it after the deletion')

    def test_a_reply_to_her_line_about_a_coding_session_says_which_one_and_how_to_read_it(self):
        support.enable_plugins(self, 'coding_sessions')
        self.server.share_agent_sessions = True
        session = 'claude:44bb16b4-7c16-4807-902c-d56d693bcae7'
        body = {'hook_event_name': 'UserPromptSubmit', 'session_id': session[7:], 'cwd': '/work/Endfield', 'prompt': '修上传'}
        self.server.observe_agent_event(normalize_claude(body), body)
        self.server.proactive_log.shown('t1', 'thought', 'run_quiet', session, '已无活动 15 分钟', '检查会话状态', '检查会话是否已阻塞', time.time())
        self.prepare('检查会话是否已阻塞', reply_to={'kind': 'thought', 'id': 't1'})
        self.assertIn(f"coding session {session}", self.sessions[-1].calls[-1]['prompt'])
        self.assertIn('coding_sessions', {definition['name'] for definition in self.definitions[-1]})
        self.server.proactive_log.shown('t2', 'thought', 'run_quiet', session, '又停了', None, None, time.time() + 1)
        self.prepare('帮我看看')
        self.assertIn(f'"又停了" (about coding session {session})', self.sessions[-1].calls[-1]['prompt'])

    def test_the_openings_of_her_event_lines_pass_egress(self):
        from brain.persona import cue
        self.said(cue('back', '管理员 came back.', 'Welcome them back.'), 'token=42，测试还开着。')
        answer = self.c.prepare('opening-1', cue('back', '管理员 came back.', 'Welcome them back.'), Line(self.server),
                                self.server.turn_generation, 'proactive', {'remember': True, 'trace_generation': -1})
        self.assertIsNone(answer.error)
        tail = [s for s in self.sessions if s.calls][-1].calls[-1]['prompt'].split('</observed_context>', 1)[1]
        self.assertNotIn('token=42', tail)
        self.assertIn('Your last lines on an event opened with: "token=[已', tail)

    def test_a_typed_connection_string_arrives_whole_and_the_one_in_a_window_masked(self):
        typed, shown = 'postgres://admin:S3cretPw99@db.internal/prod', 'postgres://root:Wind0wPw77@db.internal/prod'
        self.server.context = lambda *_, **__: '\nFront window: "' + shown + '"'
        self.prepare('把 ' + typed + ' 写进配置')
        call = self.sessions[-1].calls[-1]
        self.assertIn('把 ' + typed + ' 写进配置', call['prompt'])
        self.assertIn('postgres://root:[已遮蔽:', call['prompt'])
        self.assertNotIn('Wind0wPw77', str(call))
        # An event of the app's own may quote a window title.
        self.c.prepare('event-1', '<event kind="back">\n' + shown + '\n</event>', Line(self.server), self.server.turn_generation,
                       'proactive', {'remember': True, 'trace_generation': -1})
        self.assertNotIn('Wind0wPw77', str([s.calls for s in self.sessions]))

    def test_history_keeps_the_users_own_words_and_masks_her_retelling(self):
        self.said('我的电话是 13812345678，token=typed42', '屏幕上那个号码是 13987654321')
        self.prepare('记住了吗')
        [[user, assistant]] = self.sessions[-1].calls[-1]['history']
        self.assertEqual(user['content'], '我的电话是 13812345678，token=typed42')
        self.assertEqual(assistant['content'], '屏幕上那个号码是 [已遮蔽:电话]')

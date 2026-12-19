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
from infra.store import open_store  # noqa: E402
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

    def test_the_motion_reminder_comes_with_the_style_note_only_while_she_has_gestures(self):
        self.prepare('你好')
        self.assertNotIn('[motion:', self.sessions[-1].calls[-1]['prompt'])
        self.server.mouth.motion_phrases = ['waves her hand', 'bows slightly']
        self.prepare('又见面了')
        before_style = self.sessions[-1].calls[-1]['prompt'].split('\n<reply_style>', 1)[0].rsplit('\n', 1)[-1]
        self.assertIn('[motion:', before_style)

    def test_no_motion_marker_is_asked_for_while_her_posture_holds_her_body(self):
        from character_agent.turn_context import MOTION_REMINDER
        self.server.mouth.motion_phrases = ['waves her hand', 'bows slightly']
        self.server.spatial = SimpleNamespace(holds_posture=lambda: True, facing_status=lambda: {})
        self.prepare('又见面了')
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertNotIn(MOTION_REMINDER, prompt)
        self.assertNotIn('Motions in your last replies', prompt)
        self.assertIn('No [motion:] marker this turn: your body is busy.', prompt)
        self.server.spatial = SimpleNamespace(holds_posture=lambda: False, facing_status=lambda: {})
        self.prepare('再见')
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertIn(MOTION_REMINDER, prompt)
        self.assertNotIn('your body is busy', prompt)

    def test_the_main_session_names_only_the_tools_its_plugins_offer(self):
        from character_agent.integration import CharacterAgentController
        from infra import plugins
        named = ('task_plan', 'task_continue', 'background_start', 'dispatch_session', 'artifact_verify', 'desktop_verify')
        self.server.computer_control = object()
        with patch('tool_gateway.computer_toolset.available', return_value=False):
            self.prepare('帮我整理成一份报告')
        system = self.sessions[-1].calls[-1]['system_prompt']
        for name in named:
            self.assertIn(name, system)
        # Default plugins: no personal_agent (workspace, jobs, task ledger) and no Companion bridge.
        tasks, self.server.tasks, self.server.computer_control = self.server.tasks, None, None
        root = self.fixture.root / 'default-plugins'; root.mkdir()
        with patch.dict(plugins.resolved, plugins.DEFAULTS):
            other = self.server.character_agent = CharacterAgentController(
                self.server, root, session_factory=self.c.session_factory_override)
            def restore():
                other.close(); other.store.close()
                self.server.character_agent, self.server.tasks = self.c, tasks
            self.addCleanup(restore)
            other.configure({'backend': 'pi', 'runtime_source': 'bundled'})
            answer = other.prepare('default', '帮我整理成一份报告', threading.Event(), self.server.turn_generation, 'text',
                                   {'remember': True, 'reset': -1})
        self.assertIsNone(answer.error)
        system = self.sessions[-1].calls[-1]['system_prompt']
        for name in named:
            self.assertNotIn(name, system)

    def test_turn_context_refreshes_local_date_at_midnight(self):
        from datetime import datetime, timedelta, timezone
        clock = SimpleNamespace(now=lambda: SimpleNamespace(astimezone=lambda: moments.pop(0)))
        moments = [datetime(2026, 10, 27, 23, 59, 59, tzinfo=timezone(timedelta(hours=8))),
                   datetime(2026, 10, 28, 0, 0, 1, tzinfo=timezone(timedelta(hours=8)))]
        with patch('character_agent.integration.datetime', clock, create=True):
            self.prepare('午夜前')
            self.prepare('午夜后')
        self.assertIn('Local time: 2026-10-27 23:59 Tuesday (UTC+08:00)', self.sessions[0].calls[0]['prompt'])
        self.assertIn('Local time: 2026-10-28 00:00 Wednesday (UTC+08:00)', self.sessions[0].calls[1]['prompt'])
        self.assertEqual(self.sessions[0].calls[1]['prompt'].count('Local time'), 1)

    def test_foreground_records_explicit_harness_identity_and_cost(self):
        from models.usage import UsageMeter
        self.server.usage = UsageMeter(self.db, lock=self.server.memory.lock)
        def script(session, prompt, options):
            yield {'type': 'result', 'success': True, 'final_text': 'Hello', 'model': 'sdk-model',
                   'usage': {'input_tokens': 100, 'output_tokens': 10, 'cache_creation_input_tokens': 0,
                             'cache_read_input_tokens': 20}, 'cost_usd': .15,
                   'model_usage': {'sdk-model': {'costUSD': .15}}}
        self.fixture.script = script
        for backend, provider, recorded in (('pi', 'deepseek', 'deepseek'), ('codex', '', 'openai')):
            self.c.configure({'backend': backend, 'runtime_source': 'local', 'provider': provider})
            config = self.c.settings.snapshot()
            with patch.object(self.server.usage, 'record', wraps=self.server.usage.record) as record:
                self.prepare('记录本轮用量')
            kwargs = record.call_args.kwargs
            self.assertEqual(kwargs.get('provider'), recorded)
            self.assertEqual(kwargs.get('channel'), backend + '_' + config['auth_source'])
            self.assertEqual(kwargs.get('cost_usd'), .15)
            self.assertEqual(kwargs.get('cost_source'), 'sdk_estimate')
        self.assertNotIn('unknown', self.server.usage.today()['by_channel'])
        self.assertEqual(self.server.usage.today()['usage_missing'], 0)

    def ask_then_chat(self, session, prompt, options):
        if len(session.calls) == 1:
            yield from session.use(options, 'ask_user', {'questions': [
                {'id': 'use', 'question': '报告用途？'}, {'id': 'when', 'question': '截止哪天？'}]})
            return
        yield from chat(session, prompt, options)

    def test_pending_question_is_named_in_the_next_turn_context(self):
        self.fixture.script = self.ask_then_chat
        self.prepare('整理费用，先询问用途')
        self.assertEqual([row['state'] for row in self.c.interactions.list()], ['pending'])
        self.prepare('今天天气怎么样')
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertIn('Your open questions to the user: "报告用途？"; "截止哪天？"', prompt)
        self.assertIn('Your open questions listed in the material are not answered by this message', prompt)

    def test_runtime_directives_stay_outside_observed_context_and_telemetry_is_stripped(self):
        from character.proactive_log import ProactiveLog
        self.server.proactive_log = ProactiveLog(self.db)
        self.server.proactive_log.shown('l1', 'line', 'comment', None, '要我把周报发给你吗', None, None, 1.0)
        self.fixture.script = self.ask_then_chat
        self.prepare('整理费用，先询问用途')
        self.server.speech = SimpleNamespace(interrupted=lambda: 'prev-line', language=None,
                                             engine=SimpleNamespace(provider='gsv_remote'))
        self.server.attention = SimpleNamespace(
            idle_s=lambda: 0, summary=lambda *a: {'active_s': 0, 'items': []},
            latest_selection=lambda: None, current_page=lambda: None, recent_page=lambda: None)
        observed = {
            'available': True, 'character_id': 'aster', 'processing_character_id': 'aster',
            'tasks': [], 'current_sources': [],
            'queue': {'by_origin': {}, 'oldest_pending_age_seconds': 0, 'all_characters': {'aster': 0},
                      'exact_replay_aliases': 3, 'expired_fresh': 2, 'batch_source_limit': 12, 'batch_char_budget': 40000},
        }
        with patch.object(self.c.observations, 'context', lambda: observed), \
                patch.object(self.server, 'activity', lambda: {
                    'activity': 'idle', 'confidence': 0.8, 'subject': None, 'facts': [],
                    'mode': 'relaxing', 'state': 'idle', 'thread': None, 'on_mind': None,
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
        for quoted in ('"报告用途？"', '要我把周报发给你吗'):  # stored text is material, never a directive
            self.assertIn(quoted, material)
            self.assertNotIn(quoted, after)
        for telemetry in ('next_cursor', 'material_is_instruction', 'memory_storage_paused', 'profile_kind',
                          'exact_replay_aliases', 'expired_fresh', 'batch_source_limit', 'batch_char_budget',
                          'all_characters', 'processing_character_id'):
            self.assertNotIn(telemetry, prompt)
        self.assertNotIn('Last body receipt', prompt)

    def test_last_body_receipt_only_injected_when_facing_available(self):
        self.server.spatial = SimpleNamespace(facing_status=lambda: {'available': False, 'reason': 'no_facing_receipt'})
        self.prepare('你好')
        self.assertNotIn('Last body receipt', self.sessions[-1].calls[-1]['prompt'])
        self.server.spatial = SimpleNamespace(facing_status=lambda: {'available': True, 'requested_yaw': 30, 'phase': 'requested'})
        self.prepare('你好')
        self.assertIn('Last body receipt', self.sessions[-1].calls[-1]['prompt'])

    def test_front_window_deduplication_matches_sanitized_text(self):
        from observation.attention import AttentionStore
        from observation.blacklist import Blacklist
        from observation.capture import CaptureManager
        from support import deny_blacklist
        s, root = self.server, self.fixture.root
        raw_text = 'Contact alice@example.com for details ' * 5
        sanitized_text = s.egress.observed(raw_text)
        front = {'window_id': 42, 'pid': 1234, 'app': 'Mail', 'title': 'Inbox'}
        (root / 'config.json').write_text(json.dumps({'share_window_text': True}), encoding='utf-8')
        black = Blacklist(deny_blacklist(root / 'blacklist.json'))
        s.attention = AttentionStore(root / 'attention.sqlite', black)
        self.addCleanup(s.attention.close)
        s.attention.ingest({'ts': time.time(), 'idle_s': 0, 'front': front})
        s.privacy_config = str(root / 'config.json')
        s.capture = CaptureManager(s.feed, black, lambda: front, root / 'capture.log', share_text=True)
        s.sync_privacy()
        s.capture.text({**front, 'text': raw_text, 'source': 'ax', 'secure_input': False})
        sources = [{'id': 'frame-9', 'preview': sanitized_text, 'total_chars': len(sanitized_text),
                    'metadata': {'app': 'Mail', 'title': 'Inbox'}}]
        before = s.egress.redactions['email']
        with patch.object(self.c.observations, 'context', lambda: {'available': True, 'current_sources': sources}):
            self.prepare('你好')
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertNotIn("Text in the user's front window", prompt)
        self.assertEqual(prompt.count('[已遮蔽:邮箱]'), 5)
        self.assertEqual(s.egress.redactions['email'], before)  # the comparison masks nothing that leaves

    def test_a_recall_word_brings_one_related_episode_with_its_date(self):
        from support import add_episode
        start = time.mktime((2026, 12, 10, 15, 0, 0, 0, 0, -1))
        add_episode(self.server.episodes, start, start + 600, '比较读书会场地', '比较了青禾和松间两个读书会场地的价格。')
        add_episode(self.server.episodes, start, start + 600, '读书会书单', '整理了读书会场地附近书店的书单。')
        with patch.object(self.server, 'page_text_allowed', return_value=True):
            self.prepare('还记得上次比较的读书会场地吗')
            recalled = self.sessions[-1].calls[-1]['prompt']
            self.prepare('比较的读书会场地定了吗')
            plain = self.sessions[-1].calls[-1]['prompt']
        self.assertIn('"date":"2026-12-10"', recalled)
        self.assertEqual((recalled.count('青禾和松间'), recalled.count('书店的书单')), (1, 0))
        self.assertNotIn('青禾和松间', plain)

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

    def test_another_characters_waiting_approval_card_stays_out_of_her_signals(self):
        cards = []
        self.server.signals = SimpleNamespace(own_approval=lambda ident, title: cards.append(title))
        self.waiting_card('their-run', 'Write: notes.md', character_id='someone-else')
        self.waiting_card('own-run', 'Bash: npm test -- --ci')
        for _ in range(100):
            if cards:
                break
            time.sleep(0.01)
        self.assertEqual(cards, ['Bash: npm test -- --ci'])

    def test_a_temporary_conversation_is_not_told_of_her_waiting_approval(self):
        self.waiting_card('own-run', 'Bash: npm test -- --ci')
        self.prepare('你卡在哪了', remember=False)
        self.assertNotIn('Your work waits', self.sessions[-1].calls[-1]['prompt'])

    def test_an_untitled_waiting_approval_is_named_as_a_tool_call(self):
        self.waiting_card('own-run', None)
        self.prepare('你卡在哪了')
        self.assertRegex(self.sessions[-1].calls[-1]['prompt'], r'\nYour work waits for the user to approve: "a tool call" \(\d+ s\)')

    def test_every_path_of_the_selected_material_is_named(self):
        folders = [self.fixture.root / f'folder{i}' for i in range(3)]
        files = [self.fixture.root / f'note{i:02}.txt' for i in range(14)]
        for folder in folders:
            folder.mkdir()
        for file in files:
            file.write_text('x', encoding='utf-8')
        scope = self.c.workspace.create_scope([str(f) for f in folders], files=[str(f) for f in files])
        answer = self.c.prepare('scope-1', '看看这些', threading.Event(), self.server.turn_generation, 'text',
                                {'remember': True, 'reset': -1}, scope_id=scope['scope_id'])
        self.assertIsNone(answer.error)
        prompt = self.sessions[-1].calls[-1]['prompt']
        for path in [f['path'] for f in scope['files']] + [r['path'] + '/' for r in scope['roots']]:
            self.assertIn(path, prompt)
        self.assertNotIn('in all)', prompt)

    def test_her_own_work_in_focus_is_named_as_hers(self):
        snapshot = {'epoch': 1, 'sessions': [], 'outcomes': [],
                    'focus': {'display_session': 'role:run-1', 'state': 'awaiting_approval'}}
        with patch.object(self.server.registry, 'snapshot', return_value=snapshot), \
                patch.object(self.server, 'external_session_activity_allowed', return_value=True):
            context = self.server.context('你在忙什么')
        self.assertIn('Focus: her own work awaiting_approval', context)

    def test_her_waiting_approval_card_is_named_in_the_turn_context(self):
        self.waiting_card('own-run', 'Bash: npm test -- --ci')
        self.prepare('你卡在哪了')
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertRegex(prompt, r'\nYour work waits for the user to approve: "Bash: npm test -- --ci" \(\d+ s\)')

    def test_the_side_brief_names_the_approval_the_work_waits_for(self):
        runtime = self.foreground_run()
        self.waiting_card('fg-run', 'Bash: npm test -- --ci')
        self.waiting_card('other-run', 'Write: notes.md')
        brief = self.brief(runtime)
        self.assertEqual([card['title'] for card in brief['waiting_for_approval']], ['Bash: npm test -- --ci'])

    def test_her_waiting_approval_card_goes_to_her_signals(self):
        cards = []
        self.server.signals = SimpleNamespace(own_approval=lambda ident, title: cards.append(title))
        self.waiting_card('own-run', 'Bash: npm test -- --ci')
        for _ in range(100):  # the card's event reaches her signals a moment after it is pending
            if cards:
                break
            time.sleep(0.01)
        self.assertEqual(cards, ['Bash: npm test -- --ci'])

    def test_no_pending_question_leaves_context_unchanged(self):
        self.prepare('今天天气怎么样')
        self.assertNotIn('Your open questions', self.sessions[-1].calls[-1]['prompt'])

    def test_dismissed_question_is_not_named_again(self):
        self.fixture.script = self.ask_then_chat
        self.prepare('整理费用，先询问用途')
        card = self.c.interactions.list()[0]
        self.c.interactions.dismiss(card['request_id'], card['revision'])
        self.prepare('今天天气怎么样')
        self.assertNotIn('Your open questions', self.sessions[-1].calls[-1]['prompt'])

    def test_surface_names_where_the_line_came_from(self):
        for surface, name in (('quick_input', 'desktop quick input'), ('bubble_reply', 'a reply to your bubble'),
                              ('thought_offer', 'accepting your suggestion'), ('chat', 'the chat page')):
            self.prepare('好', surface=surface)
            self.assertIn('\nSent from: ' + name + '\n', self.sessions[-1].calls[-1]['prompt'])
        self.prepare('好')
        self.assertNotIn('Sent from', self.sessions[-1].calls[-1]['prompt'])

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

    def test_a_control_tree_brings_the_ways_to_help_as_a_directive_naming_only_the_ways_offered(self):
        from infra import plugins
        controls = 'app com.example.notes | window 4 | snapshot s1\n1 window 笔记\n\t2 checkbox 粗体'

        def turn(reading, acting, **trace):
            self.server.computer_control = object() if reading or acting else None
            status = {'enabled': acting, 'reading': reading or acting}
            with patch.dict(plugins.resolved, screen_reading=reading, computer_use=acting), \
                    patch('tool_gateway.desktop.status', return_value=status):
                self.prepare('带我把这段加粗', **trace)
            call = self.sessions[-1].calls[-1]
            return call['prompt'].split('</observed_context>'), call['system_prompt']

        (material, directives), system = turn(True, True, controls=controls)
        for way in ('- Explain,', '[point:#n]', '- Guide,', 'desktop_task with mode guide', '- Act,', 'mode act.',
                    '「带我把字号改成 24」', 'Walk me through'):
            self.assertIn(way, directives)
            self.assertNotIn(way, material)
        for way in ('- Explain,', '「带我把字号改成 24」'):
            self.assertNotIn(way, system)
        (_, directives), _ = turn(True, False, controls=controls)
        self.assertIn('- Guide,', directives)
        self.assertNotIn('mode act', directives)
        self.assertIn('show the way while computer use is off', directives)
        (_, directives), _ = turn(True, True)
        self.assertNotIn('- Explain,', directives)
        (_, directives), _ = turn(False, False, controls=controls)
        self.assertNotIn('- Explain,', directives)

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

    def test_everyday_english_brings_no_live_collaboration_hint(self):
        from character_agent.turn_context import execution_hint
        for text in ('As I said, the report is late', 'draw conclusions from this'):
            self.assertEqual(execution_hint(text, set()), '', text)
        for text in ('draw a box around the button', 'annotate this'):
            self.assertIn('live desktop collaboration', execution_hint(text, set()), text)

    def test_live_offer_is_foreground_only_and_cannot_be_combined_with_an_ordinary_click(self):
        from infra import plugins
        from test_live_session import LiveSessionTest
        live = LiveSessionTest()
        live.setUp()
        self.addCleanup(live.doCleanups)
        self.server.computer_control = object()
        live.frame(1)
        def propose(session, prompt, options):
            yield from session.use(options, "desktop_live", {})
            yield from session.use(options, "desktop_act", {"action": "press", "snapshot_id": "s", "element_id": "x"})
            yield from chat(session, prompt, options)
        self.fixture.script = propose
        text = "把两笔差异在报表上圈出"
        with patch.dict(plugins.resolved, computer_use=True, screen_live=True), \
                patch.object(self.server, "live", live.live), \
                patch("tool_gateway.computer_toolset.available", return_value=("act", "guide")):
            self.prepare(text)
            result, blocked = self.sessions[-1].responses
            self.assertEqual(result[2]["status"], "awaiting_user_confirmation")
            self.assertEqual(blocked[2]["error"]["code"], "desktop_path_already_selected")
            self.assertEqual(live.session.texts, [])
            self.prepare(text, remember=False)
            self.assertEqual(self.sessions[-1].responses[0][2]["error"]["code"], "tool_not_available")

    def test_a_live_offer_that_failed_leaves_the_ordinary_desktop_path_open(self):
        from infra import plugins
        from test_live_session import LiveSessionTest
        live = LiveSessionTest()
        live.setUp()
        self.addCleanup(live.doCleanups)
        self.server.computer_control = object()
        live.frame(1)
        def propose(session, prompt, options):
            live.live._live.view_epoch += 1  # the view moved on after the offer was made
            yield from session.use(options, "desktop_live", {})
            yield from session.use(options, "desktop_act", {"action": "press", "snapshot_id": "s", "element_id": "x"})
            yield from chat(session, prompt, options)
        self.fixture.script = propose
        with patch.dict(plugins.resolved, computer_use=True, screen_live=True), \
                patch.object(self.server, "live", live.live), \
                patch("tool_gateway.computer_toolset.available", return_value=("act", "guide")):
            self.prepare("把两笔差异在报表上圈出")
            failed, acted = self.sessions[-1].responses
            self.assertEqual(failed[2]["error"]["code"], "live_view_changed")
            self.assertNotEqual((acted[2].get("error") or {}).get("code"), "desktop_path_already_selected")

    def test_guide_examples_follow_a_control_tree_and_stay_out_of_the_system_prompt(self):
        card = self.server.characters.load_card('aster')
        guide = [{'scene': 'guide', 'live': f'窗口 {n}\n1 window 设置\n\t2 button 保存', 'user': f'怎么保存 {n}',
                  'reply': f'[intent:explain][point:#2]这里，第 {n} 个。'} for n in range(4)]
        controls = 'app com.example.notes | window 4 | snapshot s1\n1 window 笔记\n\t2 button 新建'
        with patch.object(self.server.characters, 'load_card', return_value={**card, 'examples': card['examples'] + guide}):
            self.prepare('新建在哪', controls=controls)
            call = self.sessions[-1].calls[-1]
            tree = call['prompt'].index('\t2 button 新建')
            shown = [call['prompt'].find(f'怎么保存 {n}') for n in range(4)]
            self.assertTrue(tree < shown[0] < shown[1] < shown[2], shown)
            self.assertEqual(shown[3], -1)  # at most three
            self.prepare('今天天气怎么样')
            plain = self.sessions[-1].calls[-1]
        self.assertNotIn('怎么保存', plain['prompt'])
        for system in (call['system_prompt'], plain['system_prompt']):
            self.assertNotIn('怎么保存', system)
            self.assertIn(card['examples'][0]['reply'], system)
        self.assertEqual(call['system_prompt'], plain['system_prompt'])

    def test_reply_to_quotes_her_line_or_thought_through_egress(self):
        from character.proactive_log import ProactiveLog
        self.server.proactive_log = ProactiveLog(self.db)
        self.server.proactive_log.shown('l1', 'line', 'comment', None, '要我把周报发给 alice@example.com 吗', None, None, 1.0)
        self.server.proactive_log.shown('t1', 'thought', 'finished', None, '那个测试好像一直红着', '帮我看看', '好，帮我看看', 1.0)
        self.prepare('好啊', reply_to={'kind': 'line', 'id': 'l1'})
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertIn('\nYour line the user is replying to: "要我把周报发给 [已遮蔽:邮箱] 吗"', prompt)
        self.assertNotIn('alice@example.com', prompt)
        self.prepare('好，帮我看看', reply_to={'kind': 'thought', 'id': 't1'})
        self.assertIn('\nYour line the user is replying to: "那个测试好像一直红着"', self.sessions[-1].calls[-1]['prompt'])
        self.prepare('嗯', reply_to={'kind': 'thought', 'id': 'l1'})
        self.assertIn('\nReplying to an earlier line of yours whose text is gone', self.sessions[-1].calls[-1]['prompt'])
        self.server.proactive_log = None
        self.prepare('嗯', reply_to={'kind': 'line', 'id': 'l1'})
        self.assertIn('\nReplying to an earlier line of yours whose text is gone', self.sessions[-1].calls[-1]['prompt'])
        self.prepare('今天天气怎么样')
        self.assertNotIn('Replying to', self.sessions[-1].calls[-1]['prompt'])
        self.assertNotIn('replying to:', self.sessions[-1].calls[-1]['prompt'])

    def test_reply_to_her_answer_quotes_it_from_this_conversations_history(self):
        from character.proactive_log import ProactiveLog
        self.server.proactive_log = ProactiveLog(self.db)
        self.server.history.record(turn_id='a1', source='text', character_id='aster', persona_revision='v1',
                                   user_text='周报呢', reply='周报我发给 alice@example.com 了', state='completed',
                                   started_at=1.0)
        self.prepare('谢谢', reply_to={'kind': 'line', 'id': 'a1'})
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertIn('\nYour line the user is replying to: "周报我发给 [已遮蔽:邮箱] 了"', prompt)
        self.assertNotIn('alice@example.com', prompt)
        self.server.history.conversations.create()  # the new one is active
        self.prepare('嗯', reply_to={'kind': 'line', 'id': 'a1'})
        self.assertIn('\nReplying to an earlier line of yours whose text is gone', self.sessions[-1].calls[-1]['prompt'])

    def job(self, title, conversation, state, age):
        store = self.c.jobs.store
        with store.lock:
            job = store.submit(title, {}, conversation_id=conversation)
            store.db.execute('UPDATE personal_jobs SET state=?,updated_at=? WHERE job_id=?',
                             (state, time.time() - age, job['job_id']))
            store.db.commit()
        return job['job_id']

    def job_index(self):
        prompt = self.sessions[-1].calls[-1]['prompt']
        start = prompt.index('{', prompt.index('Goals and background work'))
        return json.JSONDecoder().raw_decode(prompt, start)[0]

    def test_job_index_spans_conversations_and_includes_recent_failures(self):
        a = self.server.history.conversations.active
        failed = self.job('整理上周报表', a, 'failed', 2 * 86400)
        old = self.job('很久以前的任务', a, 'failed', 8 * 86400)
        self.server.history.conversations.create()
        self.prepare('报表怎么样了')
        self.assertIn('failed and interrupted are past states, see updated_at',
                      self.sessions[-1].calls[-1]['prompt'])
        jobs = {job['job_id']: job for job in self.job_index()['jobs']}
        self.assertEqual(jobs[failed]['state'], 'failed')
        self.assertIs(jobs[failed]['same_conversation'], False)
        self.assertEqual(set(jobs[failed]), {'job_id', 'title', 'state', 'updated_at', 'same_conversation'})
        self.assertNotIn(old, jobs)

    def test_job_index_is_bounded_and_current_conversation_first(self):
        a = self.server.history.conversations.active
        long = '很长的标题' * 20
        for i in range(14):
            self.job(long + str(i), 'elsewhere', ('failed', 'interrupted', 'waiting_user')[i % 3], i * 60)
        mine = self.job('本对话的任务', a, 'running', 3600)
        self.prepare('最近的任务')
        index = self.job_index()
        jobs = index['jobs']
        self.assertLessEqual(len(jobs), 10)
        self.assertLessEqual(len(json.dumps(jobs, ensure_ascii=False)), 2000)
        self.assertEqual(index.get('jobs_truncated', 0), 10 - len(jobs))
        self.assertEqual(jobs[0]['job_id'], mine)
        self.assertTrue(jobs[0]['same_conversation'])
        self.assertEqual(jobs[1]['title'], long[:60])
        self.assertTrue(all(len(job['title']) <= 60 for job in jobs))
        updated = [job['updated_at'] for job in jobs[1:]]
        self.assertEqual(updated, sorted(updated, reverse=True))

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

    def use_reply_language(self, setting):
        self.c.settings.save({**self.c.settings.snapshot(), 'reply_language': setting})

    def test_the_reply_language_rule_is_in_the_system_and_its_tag_ends_the_wrapper(self):
        from brain.language import SYSTEM_RULE
        for setting, text, language in (('auto', 'Can you check why the build failed?', 'English'),
                                         ('ja', '今天天气怎么样', 'Japanese'), ('zh-Hans', 'How are you doing today', 'Simplified Chinese')):
            with self.subTest(setting=setting):
                self.use_reply_language(setting)
                self.prepare(text)
                call = self.sessions[-1].calls[-1]
                self.assertIn(SYSTEM_RULE, call['system_prompt'])
                self.assertTrue(call['prompt'].endswith(f'\n<reply_language>{language}</reply_language>\n{text}'), call['prompt'][-200:])
                self.assertEqual(call['prompt'].count('<reply_language>'), 1)

    def test_the_turn_hands_the_reply_language_to_the_runtime_for_its_fixed_notes(self):
        from character_agent.runtime import PersonalAgentRuntime
        run = PersonalAgentRuntime.run
        for setting, language in (('en', 'en'), ('ja', 'ja'), ('harness', None)):
            with self.subTest(setting=setting), patch.object(PersonalAgentRuntime, 'run', autospec=True, side_effect=run) as spy:
                self.use_reply_language(setting)
                self.prepare('Can you check why the build failed?')
                self.assertEqual(spy.call_args.kwargs['language'], language)

    def test_harness_reply_language_sends_neither_the_rule_nor_the_tag(self):
        from brain.language import SYSTEM_RULE
        self.use_reply_language('harness')
        self.prepare('Can you check why the build failed?')
        call = self.sessions[-1].calls[-1]
        self.assertNotIn(SYSTEM_RULE, call['system_prompt'])
        self.assertNotIn('reply_language', call['prompt'])
        self.assertTrue(call['prompt'].endswith('\nCan you check why the build failed?'))

    def test_only_the_users_own_turn_moves_the_auto_language(self):
        self.use_reply_language('auto')
        self.c.reply_language.pinned = 'zh-Hans'  # as on a Chinese system
        answer = self.c.prepare('turn-tap', 'Can you check why the build failed?', threading.Event(),
                                self.server.turn_generation, 'tap', {'remember': True, 'reset': -1})
        self.assertIsNone(answer.error)
        self.assertTrue(self.sessions[-1].calls[-1]['prompt'].endswith('<reply_language>Simplified Chinese</reply_language>\n'
                                                                      'Can you check why the build failed?'))
        self.prepare('Can you check why the build failed?')
        self.assertIn('<reply_language>English</reply_language>', self.sessions[-1].calls[-1]['prompt'])

    def test_side_and_unremembered_runs_start_the_harness_without_its_own_tools(self):
        with patch.object(self.c, '_session_factory', wraps=self.c._session_factory) as factory:
            self.prepare('普通对话')
            self.prepare('临时对话', remember=False)
            self.c.prepare('side-turn', '旁路对话', threading.Event(), self.server.turn_generation, 'text',
                           {'remember': True, 'reset': -1}, side=True)
            self.c.prepare('tap-turn', '', threading.Event(), self.server.turn_generation, 'tap',
                           {'remember': True, 'reset': -1})
            self.prepare('又一次普通对话')
        self.assertEqual([call.kwargs.get('native_tools', True) for call in factory.call_args_list],
                         [True, False, False, False, True])

    def test_a_tap_after_a_text_turn_opens_a_session_without_the_harness_tools(self):
        with patch.object(self.c, '_session_factory', wraps=self.c._session_factory) as factory:
            self.prepare('普通对话')
            self.c.prepare('tap-turn', '', threading.Event(), self.server.turn_generation, 'tap',
                           {'remember': True, 'reset': -1})
        self.assertEqual([call.kwargs.get('native_tools', True) for call in factory.call_args_list], [True, False])
        self.assertEqual(len(self.sessions), 2)

    def tap(self, line_id):
        answer = self.c.prepare(line_id, '', threading.Event(), self.server.turn_generation, 'tap',
                                {'remember': True, 'reset': -1})
        self.assertIsNone(answer.error)
        return answer

    def test_her_own_lines_share_one_resident_session_that_hears_only_new_turns(self):
        # Her retelling is masked in what the harness gets, and only there.
        self.server.mouth.history = [[{'role': 'user', 'content': '早上好'},
                                      {'role': 'assistant', 'content': '屏幕上那个号码是 13987654321'}]]
        with patch.object(self.c, '_session_factory', wraps=self.c._session_factory) as factory:
            self.tap('tap-1')
            self.c.delivered(self.server.mouth.history, 'tap-1')
            self.server.mouth.history.append([{'role': 'user', 'content': '我去开会了'}, {'role': 'assistant', 'content': '去吧'}])
            self.c.delivered(self.server.mouth.history, 'turn-x')
            self.tap('tap-2')
        self.assertEqual([call.args[2][:9] for call in factory.call_args_list], ['embodied-'])
        [session] = self.sessions
        first, second = session.calls
        self.assertNotIn('Turns this session has not seen', first['prompt'])
        self.assertIn('Turns this session has not seen', second['prompt'])
        self.assertIn('我去开会了', second['prompt'])
        self.assertNotIn('早上好', second['prompt'])

    def test_her_own_lines_think_at_low_effort_unless_the_chat_route_names_one(self):
        # (main effort, chat entry effort, '-' for no entry) -> [her line's effort, the typed chat's]
        efforts = {}
        for main, chat in ((None, '-'), ('inherit', '-'), ('max', '-'), (None, None), ('high', None), (None, 'inherit'),
                           (None, 'high'), ('low', 'xhigh')):
            self.c.settings.save({**self.c.settings.snapshot(), 'effort': main, 'routes': {} if chat == '-' else
                                  {'chat': {'backend': 'codex', 'acp_agent': None, 'model': None, 'effort': chat}}})
            with patch.object(self.c, '_session_factory', wraps=self.c._session_factory) as factory:
                self.tap(f'tap-{main}-{chat}')
            efforts[main, chat] = [call.args[1]['_turn_effort'] for call in factory.call_args_list]
            self.prepare('普通对话')
            efforts[main, chat].append(self.c.runtime.effort)
        self.assertEqual(efforts, {(None, '-'): ['low', None], ('inherit', '-'): [None, None], ('max', '-'): ['max', 'max'],
                                   (None, None): ['low', None], ('high', None): [None, None],
                                   (None, 'inherit'): [None, None], (None, 'high'): ['high', 'high'],
                                   ('low', 'xhigh'): ['xhigh', 'xhigh']})

    def test_a_line_of_hers_while_the_resident_session_is_busy_runs_on_a_passing_one(self):
        started, gate = threading.Event(), threading.Event()
        self.addCleanup(gate.set)
        def script(session, prompt, options):
            if not started.is_set():
                started.set()
                gate.wait(5)
            yield from chat(session, prompt, options)
        self.fixture.script = script
        answers = []
        with patch.object(self.c, '_session_factory', wraps=self.c._session_factory) as factory:
            worker = threading.Thread(target=lambda: answers.append(self.tap('tap-1')))
            worker.start()
            self.assertTrue(started.wait(5))
            self.tap('tap-2')
            gate.set()
            worker.join(5)
            self.tap('tap-3')
        self.assertEqual([answer.error for answer in answers], [None])
        self.assertEqual([call.args[2][:9] for call in factory.call_args_list], ['embodied-', 'line-tap-'])
        resident, passing = self.sessions
        self.assertEqual((len(resident.calls), resident.closed, len(passing.calls), passing.closed), (2, 0, 1, 1))

    def assert_a_new_resident_session_after(self, invalidate):
        self.tap('tap-1')
        self.tap('tap-2')
        self.assertEqual(len(self.sessions), 1)
        invalidate()
        self.tap('tap-3')
        self.assertEqual([len(session.calls) for session in self.sessions], [2, 1])

    def test_a_changed_context_ends_the_resident_session(self):
        self.assert_a_new_resident_session_after(lambda: self.c.cancel('context_changed'))

    def test_cleared_history_ends_the_resident_session(self):
        self.assert_a_new_resident_session_after(self.c.forget)

    def test_a_resident_session_replaced_while_its_line_runs_does_not_share_its_actor(self):
        started, gate = threading.Event(), threading.Event()
        self.addCleanup(gate.set)
        def script(session, prompt, options):
            if not started.is_set():
                started.set()
                gate.wait(5)
            yield from chat(session, prompt, options)
        self.fixture.script = script
        with patch.object(self.c, '_session_factory', wraps=self.c._session_factory) as factory:
            worker = threading.Thread(target=lambda: self.tap('tap-1'))
            worker.start()
            self.assertTrue(started.wait(5))
            self.c._drop_embodied()
            self.tap('tap-2')
            gate.set()
            worker.join(5)
        first, second = [call.args[2] for call in factory.call_args_list]
        self.assertNotEqual(first, second)

    def test_another_conversation_ends_the_resident_session(self):
        def switch():
            self.server.history.conversations.create()
            self.c.delivered(self.server.mouth.history, 'turn-in-b')
        self.assert_a_new_resident_session_after(switch)

    def test_the_cards_reply_style_comes_last_before_the_tag_and_leaves_the_system(self):
        style = self.server.characters.load_card(self.server.character)['post_history_instructions']
        self.prepare('今天天气怎么样')
        call = self.sessions[-1].calls[-1]
        self.assertNotIn(style, call['system_prompt'])
        self.assertIn(f'<reply_style>\n{style}\n</reply_style>\n<reply_language>', call['prompt'])

    def test_a_side_session_reports_the_latest_step_and_never_names_the_machinery(self):
        answer = self.c.prepare('side-turn', '进行到哪了', threading.Event(), self.server.turn_generation, 'text',
                                {'remember': True, 'reset': -1}, side=True)
        self.assertIsNone(answer.error)
        system = self.sessions[-1].calls[-1]['system_prompt']
        self.assertIn('say the latest step it shows', system)
        self.assertIn('Never name the machinery to the user', system)
        self.assertIn('前台', system)
        self.assertNotIn('cannot see which step', system)

    def test_a_side_session_may_fetch_the_page_the_user_hands_it_under_search_only(self):
        self.c.configure({'web_access': 'search'})
        definitions = []
        self.c.session_factory_override = lambda offered: definitions.append(offered) or FakeSession(chat)
        answer = self.c.prepare('side-turn', '读一下这个网页', threading.Event(), self.server.turn_generation, 'text',
                                {'remember': True, 'reset': -1}, side=True, read_url='https://lake.example/a')
        self.assertIsNone(answer.error)
        self.assertIn('web_fetch', [d['name'] for d in definitions[-1]])

    def foreground_run(self, run_id='fg-run'):
        self.c.store.begin(run_id, self.server.history.conversations.active, self.server.character, 0)
        self.c._foreground_request = '跑一下单元测试'
        return SimpleNamespace(_lock=threading.Lock(), _active={'run_id': run_id, 'task_id': None})

    def brief(self, runtime):
        with patch.object(self.c, 'runtime', runtime):
            text = self.c._foreground_brief()
        return json.loads(text.split(': ', 1)[1])

    def test_the_side_brief_carries_the_latest_tool_step_and_the_steps_done(self):
        runtime = self.foreground_run()
        item = {'run_id': 'fg-run', 'kind': 'tool_call', 'name': 'shell', 'text': ''}
        self.c.store.item({**item, 'item_id': 'call-1', 'seq': 1, 'status': 'completed', 'summary': 'rg --files tests; completed'})
        self.c.store.item({**item, 'item_id': 'call-2', 'seq': 2, 'status': 'started', 'summary': 'pytest -q'})
        self.c.store.item({'run_id': 'fg-run', 'item_id': 'call-2:result', 'seq': 3, 'kind': 'tool_result', 'status': 'completed',
                           'summary': 'Tool completed', 'parent_item_id': 'call-2', 'text': ''})
        brief = self.brief(runtime)
        self.assertEqual(brief['latest_step'], {'tool': 'shell', 'summary': 'pytest -q', 'state': 'done'})
        self.assertEqual(brief['steps_done'], 2)
        self.c.store.item({**item, 'item_id': 'call-3', 'seq': 4, 'status': 'started', 'summary': 'pytest -q -x'})
        brief = self.brief(runtime)
        self.assertEqual(brief['latest_step'], {'tool': 'shell', 'summary': 'pytest -q -x', 'state': 'running'})
        self.assertEqual(brief['steps_done'], 2)

    def test_the_side_brief_counts_a_native_tool_that_failed_on_its_call_item_as_failed(self):
        runtime = self.foreground_run()
        self.c.store.item({'run_id': 'fg-run', 'item_id': 'call-1', 'seq': 1, 'kind': 'tool_call', 'name': 'execute',
                           'text': '', 'status': 'completed', 'summary': 'Tool failed'})
        brief = self.brief(runtime)
        self.assertEqual(brief['latest_step'], {'tool': 'execute', 'summary': 'Tool failed', 'state': 'failed'})
        self.assertEqual(brief['steps_done'], 0)

    def test_the_side_brief_reads_tool_events_when_the_harness_records_no_tool_items(self):
        runtime = self.foreground_run()
        self.c.store.event('fg-run', 'tool_started', {'tool': 'document_read', 'tool_call_id': 'a'})
        self.c.store.event('fg-run', 'tool_finished', {'tool': 'document_read', 'tool_call_id': 'a'})
        self.c.store.event('fg-run', 'tool_started', {'tool': 'artifact_write', 'tool_call_id': 'b'})
        brief = self.brief(runtime)
        self.assertEqual(brief['latest_step'], {'tool': 'artifact_write', 'summary': None, 'state': 'running'})
        self.assertEqual(brief['steps_done'], 1)

    def test_the_side_brief_counts_a_tool_event_that_failed_as_failed(self):
        runtime = self.foreground_run()
        self.c.store.event('fg-run', 'tool_started', {'tool': 'document_read', 'tool_call_id': 'a'})
        self.c.store.event('fg-run', 'tool_finished', {'tool': 'document_read', 'tool_call_id': 'a', 'ok': False})
        brief = self.brief(runtime)
        self.assertEqual(brief['latest_step'], {'tool': 'document_read', 'summary': None, 'state': 'failed'})
        self.assertEqual(brief['steps_done'], 0)

    def test_a_catchphrase_from_her_recent_replies_is_named_in_the_turn_tail_only(self):
        phrase = self.server.characters.load_card(self.server.character)['catchphrases'][0]['phrase']
        earlier = [[{'role': 'user', 'content': '帮我看看'}, {'role': 'assistant', 'content': phrase + '，我看看。'}]]
        quiet = [[{'role': 'user', 'content': str(i)}, {'role': 'assistant', 'content': '嗯。'}] for i in range(3)]
        self.server.mouth.history = earlier + quiet[:2]
        self.prepare('再说一次')
        call = self.sessions[-1].calls[-1]
        tail = call['prompt'].split('</observed_context>', 1)[1]
        self.assertIn(f'Catchphrases in your last 3 replies: "{phrase}"', tail)
        self.assertNotIn('Catchphrases in your last', call['system_prompt'])
        self.server.mouth.history = earlier + quiet
        self.prepare('又一次')
        self.assertNotIn('Catchphrases in your last', self.sessions[-1].calls[-1]['prompt'])

    def test_a_line_she_starts_names_the_openings_of_her_last_event_lines_and_carries_no_task_rules(self):
        from brain.persona import cue
        events = [[{'role': 'user', 'content': cue('back', '管理员 came back.', 'Welcome them back.')},
                   {'role': 'assistant', 'content': '[intent:greet][emotion:happy]' + reply}]
                  for reply in ('回来了？测试还开着。', '回来了？喝口水吧。', 'Welcome back, the build passed.')]
        self.server.mouth.history = events + [[{'role': 'user', 'content': '你好'}, {'role': 'assistant', 'content': '在呢。'}]]
        answer = self.c.prepare('opening-1', cue('back', '管理员 came back.', 'Welcome them back.'), threading.Event(),
                                self.server.turn_generation, 'proactive', {'remember': True, 'reset': -1})
        self.assertIsNone(answer.error)
        call = self.sessions[-1].calls[-1]
        self.assertIn('Your last lines on an event opened with: "回来了", "Welcome". Open this one another way.',
                      call['prompt'].split('</observed_context>', 1)[1])
        self.assertNotIn('<main_session>', call['system_prompt'])
        self.prepare('再说一次')
        call = self.sessions[-1].calls[-1]
        self.assertNotIn('Your last lines on an event', call['prompt'])
        self.assertIn('<main_session>', call['system_prompt'])

    def test_an_inline_sound_is_not_named_as_an_opening(self):
        from brain.persona import cue
        events = [[{'role': 'user', 'content': cue('back', '管理员 came back.', 'Welcome them back.')},
                   {'role': 'assistant', 'content': reply}] for reply in ('[笑]好呀，回来啦。', '(laugh) Sure, welcome back.')]
        self.server.mouth.history = events
        answer = self.c.prepare('opening-1', cue('back', '管理员 came back.', 'Welcome them back.'), threading.Event(),
                                self.server.turn_generation, 'proactive', {'remember': True, 'reset': -1})
        self.assertIsNone(answer.error)
        self.assertIn('Your last lines on an event opened with: "好呀", "Sure". Open this one another way.',
                      self.sessions[-1].calls[-1]['prompt'])

    def test_the_openings_of_her_event_lines_pass_egress(self):
        from brain.persona import cue
        self.server.mouth.history = [[{'role': 'user', 'content': cue('back', '管理员 came back.', 'Welcome them back.')},
                                      {'role': 'assistant', 'content': 'token=42，测试还开着。'}]]
        answer = self.c.prepare('opening-1', cue('back', '管理员 came back.', 'Welcome them back.'), threading.Event(),
                                self.server.turn_generation, 'proactive', {'remember': True, 'reset': -1})
        self.assertIsNone(answer.error)
        tail = self.sessions[-1].calls[-1]['prompt'].split('</observed_context>', 1)[1]
        self.assertNotIn('token=42', tail)
        self.assertIn('Your last lines on an event opened with: "token=[已', tail)

    def test_her_state_line_ends_every_prompt_even_while_she_is_as_usual(self):
        import datetime
        from character.character_state import CharacterState
        db = open_store(self.fixture.root / 'state.sqlite')
        self.addCleanup(db.close)
        noon = time.mktime(datetime.datetime.now().replace(hour=12, minute=0, second=0, microsecond=0).timetuple())
        self.server.state = CharacterState(db, lambda cid: None, clock=lambda: noon)
        self.server.state.use(self.server.character)
        line = self.server.state_view.summary(self.server.user_title())
        self.assertIn('mood steady', line)
        for text in ('在吗', '你最近怎么样'):
            self.prepare(text)
            prompt = self.sessions[-1].calls[-1]['prompt']
            self.assertTrue(prompt.endswith('</reply_language>\n' + line + '\n' + text), prompt[-300:])
            self.assertNotIn('You yourself', prompt.split('</observed_context>')[0])

    def test_history_keeps_the_users_own_phone_and_masks_her_retelling(self):
        self.server.mouth.history = [
            [{'role': 'user', 'content': '我的电话是 13812345678'},
             {'role': 'assistant', 'content': '屏幕上那个号码是 13987654321'}]]
        self.prepare('记住了吗')
        [[user, assistant]] = self.sessions[-1].calls[-1]['history']
        self.assertEqual(user['content'], '我的电话是 13812345678')
        self.assertEqual(assistant['content'], '屏幕上那个号码是 [已遮蔽:电话]')

    def test_stable_prefix_precedes_local_time_and_quantizes_seconds(self):
        from datetime import datetime, timedelta, timezone
        from character_agent.turn_context import _extract_local_time
        self.assertEqual(
            _extract_local_time('Local time: 2026-10-27 23:59:42 Tuesday (UTC+08:00)\nSessions: none'),
            ('Local time: 2026-10-27 23:59 Tuesday (UTC+08:00)', 'Sessions: none'),
        )
        clock = SimpleNamespace(now=lambda: SimpleNamespace(astimezone=lambda: moments.pop(0)))
        moments = [datetime(2026, 10, 27, 14, 10, 5, tzinfo=timezone(timedelta(hours=8))),
                   datetime(2026, 10, 27, 14, 15, 55, tzinfo=timezone(timedelta(hours=8)))]
        with patch('character_agent.integration.datetime', clock, create=True):
            self.prepare('第一句')
            self.prepare('第二句')
        p0, p1 = self.sessions[0].calls[0]['prompt'], self.sessions[0].calls[1]['prompt']
        m0 = p0.split('<observed_context authority="material_only">\n', 1)[1].split('\n</observed_context>', 1)[0]
        m1 = p1.split('<observed_context authority="material_only">\n', 1)[1].split('\n</observed_context>', 1)[0]
        self.assertTrue(m0.startswith("The user's stated preferences and agreements:"))
        self.assertTrue(m0.endswith('Local time: 2026-10-27 14:10 Tuesday (UTC+08:00)'))
        self.assertTrue(m1.endswith('Local time: 2026-10-27 14:15 Tuesday (UTC+08:00)'))
        # Stable prefix (profile + lore, before dynamic Sessions/Focus/Local time) is byte-identical across turns.
        self.assertEqual(m0.split('\nSessions:', 1)[0], m1.split('\nSessions:', 1)[0])


if __name__ == '__main__': unittest.main()

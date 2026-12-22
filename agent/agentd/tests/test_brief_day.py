from datetime import date, datetime, timedelta
import json
from pathlib import Path
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import support
from api.handler import Handler
from daemon.character_switch import CharacterSwitchMixin
from character.desk_log import DeskLog
from character.proactive_log import ProactiveLog
from infra import plugins
from infra.store import open_store
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from observation.user_now import UserNow
from personal.episodes import Episodes
from personal.history import History
from personal.memory import Memory
from sessions.registry import Registry
from traces.trace_store import TraceStore, new_trace_id
from voice.voice_provider import NoVoice


class BriefDayTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = self.tmp_root = Path(tmp.name)
        self.day = date(2026, 11, 20)
        self.start = datetime.combine(self.day, datetime.min.time()).timestamp()
        self.now = self.start + 12 * 3600
        self.db = open_store(root / 'agentd.sqlite')
        self.addCleanup(self.db.close)
        self.permissions = dict.fromkeys(('window_text', 'page_text', 'screenshots', 'background_screenshots', 'agent_sessions'), False)
        self.server = SimpleNamespace(
            clock=lambda: self.now, character='aster', memory=Memory(self.db),
            consent=SimpleNamespace(snapshot=lambda: (self.permissions, 0)), muted=False,
            observation_paused=lambda: False, character_voice_enabled=True, speech=None, character_agent=None, registry=Registry(),
            attention=None, spatial=SimpleNamespace(running=lambda: []), _pauses=[], _meetings=[],
            history_retention=lambda: None,
            characters=SimpleNamespace(package=lambda cid: SimpleNamespace(root=root / 'no-package')))
        self.switches = patch.dict(plugins.resolved, dict.fromkeys(plugins.DEFAULTS, False))
        self.switches.start()
        self.addCleanup(self.switches.stop)
        self.at = self.now
        self.history = History(self.db, clock=lambda: self.at, character_id="birch")
        self.log = ProactiveLog(self.db)
        self.trace = TraceStore(self.db, 1, clock=lambda: self.at, retention=lambda: None)
        self.desk = self.server.desk = DeskLog(self.db, clock=lambda: self.at)
        self.attention = AttentionStore(root / 'attention.sqlite', Blacklist(support.deny_blacklist(root / 'blacklist.json')),
                                        clock=lambda: self.at)
        self.addCleanup(self.attention.close)
        self.server.attention = self.server.tally = self.attention
        self.handler = Handler.__new__(Handler)
        self.handler.server = self.server
        self.handler.json = lambda code, body: (code, body)
        self.sent = []
        self.handler.send_response = self.sent.append
        self.handler.send_header = lambda *_: None
        self.handler.end_headers = lambda: None

    def request(self, query):
        self.handler.path = '/brief/day?' + query
        return self.handler._brief_day_get()

    def brief(self):
        from personal.brief_day import brief_day
        return brief_day(self.server, self.day, self.now)

    def clock(self, hours, day=0):
        return self.start + day * 86400 + hours * 3600

    def failed_turn(self, turn_id, at, source='text', code='timeout'):
        self.at = at
        trace_id = new_trace_id()
        self.trace.emit('input.received', trace_id, turn_id=turn_id, turn_generation=1, attrs={'source': source, 'text': None})
        self.trace.emit('turn.settled', trace_id, turn_id=turn_id, turn_generation=1, status='failed', duration_ms=5,
                        attrs={'state': 'failed', 'error_code': code, 'outcome': None})
        return trace_id

    def test_the_days_memories_leave_out_one_drawn_from_an_episode_the_lists_hide_until_they_let_it(self):
        lists = Blacklist(support.deny_blacklist(self.tmp_root / 'blacklist.json'))
        memory = self.server.memory
        memory.clock, memory.blacklist = (lambda: self.at), lists
        secret = support.add_episode(Episodes(self.db), self.clock(9), self.clock(10), '在写东西', apps=['Secret'])
        self.at = self.clock(10)
        memory.add('周末在写长篇小说', 'observed_context', evidence=[f'episode:{secret}@2026-11-20'])
        memory.add('周末在写长篇日记', 'asserted_by_user')
        texts = lambda: [m['text'] for m in self.brief()['memories']]
        self.assertEqual(texts(), ['周末在写长篇小说', '周末在写长篇日记'])
        lists.add('app_names', 'secret')
        self.assertEqual(texts(), ['周末在写长篇日记'])
        lists.remove('app_names', 'secret')
        self.assertEqual(texts(), ['周末在写长篇小说', '周末在写长篇日记'])

    def test_errors_list_exactly_what_err_counts_with_the_ids_to_open_each(self):
        from character_agent.services.interactions import InteractionService
        from character_agent.services.store import RunStore
        from sessions.events import normalize_claude
        plugins.resolved.update(personal_agent=True, coding_sessions=True)
        self.permissions['agent_sessions'] = True
        store = RunStore(Path(self.tmp_root) / 'runs.sqlite')
        self.addCleanup(store.close)
        InteractionService(store)
        self.server.character_agent = SimpleNamespace(store=store, workspace=None)
        at = self.clock(1)
        self.db.execute("INSERT INTO tasks(task_id,target,cwd,title,mode,state,created_at,updated_at,result_json)"
                        " VALUES('t1','character','/w','整理报告','work','failed',?,?,?)",
                        (at, at, json.dumps({'reason': 'verify_failed', 'run_id': 'job-run'})))
        self.db.execute("INSERT INTO task_events VALUES('t1',1,'failed',?,NULL)", (at,))
        for run_id, task_id, ended in (('job-run', 't1', at + 60), ('turn-run', None, at + 120)):
            store.db.execute("INSERT INTO character_runs(run_id,conversation_id,character_id,generation,state,task_id,"
                             "result,started_at,ended_at) VALUES(?,'c','aster',1,'failed',?,?,?,?)",
                             (run_id, task_id, json.dumps({'error': 'timeout'}), ended - 30, ended))
        job_trace = self.failed_turn('job-run', at + 61, 'background')
        turn_trace = self.failed_turn('turn-run', at + 121)
        quick_trace = self.failed_turn('quick-turn', self.clock(2), 'voice', 'select_model')
        self.failed_turn('old-turn', self.clock(2, -1))
        self.server.registry.ingest(normalize_claude({'session_id': 's1', 'hook_event_name': 'StopFailure'}, now=self.now))
        body = self.brief()
        self.assertTrue(body['items']['err']['enabled'])
        self.assertEqual(body['items']['err']['today'], len(body['errors']))
        self.assertEqual(body['items']['err']['yesterday'], 1)
        self.assertEqual(body['errors'], [
            {'kind': 'task', 'id': 't1', 'at': at, 'title': '整理报告', 'reason': 'verify_failed', 'task_id': 't1',
             'run_id': 'job-run', 'turn_id': None, 'trace_id': None, 'session_id': None},
            {'kind': 'run', 'id': 'job-run', 'at': at + 60, 'title': '整理报告', 'reason': 'timeout', 'task_id': 't1',
             'run_id': 'job-run', 'turn_id': None, 'trace_id': job_trace, 'session_id': None},
            {'kind': 'turn', 'id': 'turn-run', 'at': at + 121, 'title': None, 'reason': 'timeout', 'task_id': None,
             'run_id': 'turn-run', 'turn_id': 'turn-run', 'trace_id': turn_trace, 'session_id': None},
            {'kind': 'turn', 'id': 'quick-turn', 'at': self.clock(2), 'title': None, 'reason': 'select_model',
             'task_id': None, 'run_id': None, 'turn_id': 'quick-turn', 'trace_id': quick_trace, 'session_id': None},
            {'kind': 'session', 'id': 'claude:s1', 'at': self.now, 'title': None, 'reason': 'error', 'task_id': None,
             'run_id': None, 'turn_id': None, 'trace_id': None, 'session_id': 'claude:s1'}])

    def test_her_reply_line_is_the_days_last_said_reply_and_every_heard_line_counts(self):
        def turn(at, source, reply, resume=None):
            self.at = at
            self.history.record(turn_id=None, source=source, character_id='aster', persona_revision=None,
                                user_text='问', reply=reply, state='completed', started_at=at, resume_run_id=resume)
        turn(self.clock(3, -1), 'text', '昨天的回答')
        turn(self.clock(1), 'voice', '早上的回答')
        turn(self.clock(2), 'text', '中午的回答')
        turn(self.clock(3), 'text', '续跑的回答', resume='run-1')
        turn(self.clock(4), 'gift', '收到礼物')
        body = self.brief()
        self.assertEqual(body['her']['lines'], [{'at': self.clock(2), 'kind': 'reply', 'text': '中午的回答'}])
        self.assertEqual((body['items']['line']['today'], body['items']['line']['yesterday']), (4, 1))
        self.assertEqual((body['items']['turn']['today'], body['items']['turn']['yesterday']), (2, 1))

    def test_trace_reads_seek_the_week_by_stored_time(self):
        plugins.resolved.update(screen_awareness=True)
        self.failed_turn('turn', self.clock(2))
        reads = []
        self.db.set_trace_callback(reads.append)
        self.brief()
        self.db.set_trace_callback(None)
        traced = [sql for sql in reads if sql.lstrip().startswith('SELECT') and 'FROM trace_events' in sql]
        self.assertEqual(len(traced), 2)
        for sql in traced:
            plan = ' '.join(row[3] for row in self.db.execute('EXPLAIN QUERY PLAN ' + sql))
            self.assertIn('stored_at>?', plan, sql)

    def test_switches_block_source_reads(self):
        self.server.attention = self.server.tally = self.server.character_agent = self.server.registry = object()
        reads = []
        self.db.set_trace_callback(reads.append)
        body = self.brief()
        self.assertFalse(body['items']['fg']['enabled'])
        self.assertFalse(body['items']['done']['enabled'])
        self.assertEqual(body['focus']['apps'], [])
        queries = ' '.join(reads)
        for table in ('task_events', 'capture_budget', 'own_sessions'):
            self.assertNotIn(table, queries)
        self.assertNotIn('speech.finished', queries)
        self.assertNotIn('egress.checked', queries)

    def test_a_day_past_the_afk_retention_takes_its_screen_time_from_the_rollup(self):
        plugins.resolved.update(screen_awareness=True, daily_brief=True)
        old = self.day - timedelta(days=10)
        self.attention.db.execute("INSERT INTO rollup VALUES (?, 10, 'active', 1800)", (str(old),))
        self.attention.db.execute("INSERT INTO rollup VALUES (?, 10, 'app:coding', 1800)", (str(old),))
        from personal.brief_day import brief_day
        body = brief_day(self.server, old, self.now)
        self.assertEqual((body['items']['fg']['hours'][10], body['items']['fg']['today']), (30, 30))
        self.assertEqual(body['focus']['categories'][0]['minutes'], 30)

    def test_an_app_blacklisted_since_is_not_in_the_focus(self):
        plugins.resolved.update(screen_awareness=True, screen_reading=True)
        t = self.start + 3600
        for bucket, offset, duration, data in (
                ('afk', 0, 120, {'status': 'not-afk'}),
                ('window', 0, 60, {'app': 'Notes', 'bundle_id': 'com.apple.Notes'}),
                ('window', 60, 60, {'app': 'Diary', 'bundle_id': 'x.diary'}),
                ('window', 60, 30, {'app': 'Mail', 'bundle_id': 'com.apple.mail', 'title': 'Bank statement'})):
            self.attention.db.execute('INSERT INTO events(bucket,start,duration,data) VALUES(?,?,?,?)',
                                      (bucket, t + offset, duration, json.dumps(data)))
        self.assertEqual([app['name'] for app in self.brief()['focus']['apps']], ['Notes', 'Diary', 'Mail'])  # control
        self.attention.blacklist.add('bundle_ids', 'x.diary')
        self.attention.blacklist.add('title_patterns', 'Bank')
        self.assertEqual(self.brief()['focus']['apps'], [{'name': 'Notes', 'minutes': 1}])

    def test_the_days_reminders_list_delivered_and_armed_ones_but_not_cancelled(self):
        for state, at in (('armed', self.now + 3600), ('cancelled', self.start), ('fulfilled', self.now - 60),
                          ('armed', self.clock(1, day=1))):
            self.db.execute("INSERT INTO commitments(id,text,due_at,state,created_at,updated_at) VALUES(?,?,?,?,?,?)",
                            (f'{state}{at}', f'{state} call', at, state, self.start, self.now))
        self.assertEqual(self.brief()['reminders'], [
            {'title': 'fulfilled call', 'due_at': self.now - 60, 'state': 'fulfilled'},
            {'title': 'armed call', 'due_at': self.now + 3600, 'state': 'armed'}])

    def test_done_counts_only_what_the_tasks_page_lists(self):
        from character_agent.services.store import RunStore
        from sessions.events import normalize_claude
        self.permissions['agent_sessions'] = True
        plugins.resolved.update(coding_sessions=True, personal_agent=True)
        store = RunStore(Path(self.tmp_root) / 'runs.sqlite')
        self.addCleanup(store.close)
        self.server.character_agent = SimpleNamespace(store=store, workspace=None)
        # Not tasks: a background run of hers and a session the app did not start.
        store.db.execute("INSERT INTO character_runs(run_id,conversation_id,character_id,generation,state,started_at,ended_at,result)"
                         " VALUES('semantic-1','c','aster',0,'completed',?,?,'{\"purpose\":\"observation_interpret\"}')",
                         (self.now - 10, self.now))
        self.server.registry.ingest(normalize_claude({'session_id': 'ext', 'hook_event_name': 'Stop', 'cwd': '/w'}, now=self.now))
        self.assertEqual(self.brief()['items']['done']['today'], 0)
        self.db.execute("INSERT INTO task_events VALUES('t',1,'succeeded',?,NULL)", (self.now,))
        self.db.execute("INSERT INTO own_sessions (session_id,target,cwd,title,state,started_at,updated_at)"
                        " VALUES ('own:a','codex','/w','a','done',?,?)", (self.now - 60, self.now))
        self.assertEqual(self.brief()['items']['done']['today'], 2)

    def test_agent_and_coding_sources_are_independent(self):
        from character_agent.services.interactions import InteractionService
        from character_agent.services.store import RunStore
        from character_agent.services.workspace import WorkspaceService
        from sessions.events import normalize_claude
        self.permissions['agent_sessions'] = True
        plugins.resolved['coding_sessions'] = True
        self.server.registry.ingest(normalize_claude({'session_id': 's1', 'hook_event_name': 'StopFailure'}, now=self.now))
        self.db.execute("INSERT INTO task_events VALUES('t',1,'succeeded',?,NULL)", (self.now,))
        items = self.brief()['items']
        self.assertEqual([items[k]['today'] for k in ('code', 'err', 'done')], [1, 1, 0])
        plugins.resolved.update(coding_sessions=False, personal_agent=True)
        store = RunStore(Path(self.tmp_root) / 'runs.sqlite')
        self.addCleanup(store.close)
        InteractionService(store)
        workspace = WorkspaceService(self.tmp_root / 'workspace', clock=lambda: self.now)
        self.addCleanup(workspace.close)
        self.server.character_agent = SimpleNamespace(store=store, workspace=workspace)
        scope = workspace.create_scope([self.tmp_root])
        workspace.write_artifact(scope['scope_id'], 'r', 'report.txt', 'saved', effect_id='r:c2')
        store.db.execute("INSERT INTO character_run_events VALUES('r',2,'tool_finished',?,?)",
                         (json.dumps({'tool': 'artifact_write', 'tool_call_id': 'c2'}), self.now))
        store.db.execute("INSERT INTO character_interactions(request_id,run_id,kind,state,revision,created_at,expires_at)"
                         " VALUES('q','r','approval','approved',1,?,?)", (self.now, self.now + 60))
        store.db.execute("INSERT INTO character_runs(run_id,conversation_id,character_id,generation,state,started_at,ended_at)"
                         " VALUES('r','c','aster',1,'completed',?,?)", (self.now - 120, self.now))
        store.db.execute("INSERT INTO character_run_events VALUES('r',1,'tool_started',?,?)",
                         (json.dumps({'tool': 'artifact_read', 'tool_call_id': 'c1'}), self.now))
        result = self.brief()
        self.assertEqual([result['items'][k]['today'] for k in ('done', 'err', 'code')], [1, 0, 0])
        self.assertEqual(result['her']['tools']['run_minutes'], 2)
        self.assertEqual(result['her']['tools']['files_changed'], 1)
        self.assertEqual(result['her']['tools']['asked'], 1)
        self.assertEqual(result['her']['tools']['by_name'], [
            {'key': 'artifact_read', 'label': 'artifact_read', 'count': 1}])

    def test_on_desk_minutes_are_the_visible_minutes_of_the_day(self):
        plugins.resolved.update(daily_brief=True)
        self.assertIsNone(self.brief()['her']['on_desk_min'])
        shell = SimpleNamespace(avatar={'visible': True, 'reason': None, 'since': ''}, clock=lambda: self.at, _voiced=None,
                                desk=self.desk, user_now=UserNow(), _hides=[], _spans=lambda spans, until: [],
                                _ritual_lock=threading.Lock(), _ritual_kinds=None, capture=None, avatar_reported=threading.Event(),
                                guide=SimpleNamespace(clear=lambda reason: None), live=SimpleNamespace(stop=lambda cause: None),
                                voice=NoVoice(), spatial=SimpleNamespace(wake=lambda: None))
        for hours, visible in ((-2, True), (-1, False), (9, True), (10, True), (11.5, False), (11.75, False)):
            self.at = self.clock(hours)
            CharacterSwitchMixin.set_avatar(shell, visible, 'user')
        self.at = self.now
        self.assertEqual(self.brief()['her']['on_desk_min'], 150)
        _, previous = self.request('date=' + str(self.day - timedelta(days=1)))
        self.assertEqual(previous['her']['on_desk_min'], 60)

    def test_masks_are_recorded_by_kind_and_count_only(self):
        from brain.egress import EgressPolicy
        from daemon.switches import SwitchesMixin
        self.permissions['screenshots'] = True
        shell = SimpleNamespace(_trace=lambda kind, trace_id, **fields: self.trace.emit(kind, trace_id, **fields))
        egress = EgressPolicy()
        egress.on_masked = lambda counts: SwitchesMixin.egress_masked(shell, counts)
        self.at = self.clock(8)
        egress.observed('mail a@example.com or b@example.com, key sk-ant-abcdefabcdef')
        egress.observed('nothing here')
        [checked] = [e for e in self.trace.export() if e['kind'] == 'egress.checked']
        self.assertEqual(checked['attrs'], {'result': 'pass', 'category': 'email', 'redactions': 3,
                                            'kinds': {'key': 1, 'email': 2}})
        self.assertNotIn('example', json.dumps(self.trace.export(with_text=True)))
        body = self.brief()
        self.assertEqual(body['items']['mask']['today'], 3)
        self.assertEqual(body['masked'], [{'key': 'email', 'count': 2}, {'key': 'key', 'count': 1}])

    def range(self, first, last):
        self.handler.path = f'/brief/range?from={first}&to={last}'
        return self.handler._brief_range_get()

    def test_without_screen_awareness_the_day_keeps_her_stances_and_clips_and_no_screen_data(self):
        plugins.resolved.update(daily_brief=True)
        self.server.attention = None
        for n in range(0, 601, 60):
            self.attention.her(self.clock(8) + n, 'sit')
        self.attention.clip(self.clock(8), 'wave', 2.0)
        body = self.brief()
        self.assertEqual((body['her']['states']['sit'], body['her']['state_hours']['sit'][8]), (10, 10))
        self.assertEqual([(c['key'], c['plays']) for c in body['her']['clips']], [('wave', 1)])
        self.assertFalse(body['focus']['enabled'] or body['items']['fg']['enabled'])
        _, week = self.range(self.day, self.day)
        self.assertEqual((week['states']['sit'], week['apps'], week['days'][0]['recorded']), (10, [], True))

    def test_the_range_shows_no_screen_time_with_screen_awareness_off(self):
        plugins.resolved.update(daily_brief=True)
        code = {'app': 'Code', 'bundle_id': 'com.microsoft.VSCode', 'pid': 1, 'window_id': 2, 'title': 'x'}
        for n in range(61):
            self.attention.ingest({'ts': self.clock(8) + n, 'front': code, 'mouse': None, 'idle_s': 0.0,
                                   'locked': False, 'asleep': False, 'secure_input': False})
        self.at = self.now
        _, body = self.range(self.day, self.day)
        self.assertEqual((body['categories'], body['days'][0]['active_min'], body['days'][0]['total']['active_min']),
                         ([], [0] * 24, 0))

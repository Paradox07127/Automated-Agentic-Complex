from contextlib import closing
from datetime import date, datetime, timedelta
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import support
from support import trace_events
from character.desk_log import DeskLog
from character_agent.services.jobs import JobStore
from character_agent.services.store import RunStore
from infra import plugins
from infra.localtime import wall
from infra.store import open_activity, open_store
from models.usage import UsageMeter
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from personal.episodes import Episodes
from personal.history import History
from personal.brief_day import brief_day, brief_range
from personal.memory import Memory
from personal.timed import Timed, merge
from sessions.registry import Registry
from test_user_store_migrations import old_entries
from traces.trace_store import TURN_TRACE, TraceStore, new_trace_id
from voice.speech import SAMPLE_RATE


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
        self.permissions = dict.fromkeys(('window_text', 'screenshots', 'background_screenshots', 'agent_sessions'), False)
        self.server = SimpleNamespace(
            ui_token=support.UI, startup_stage='ready', no_character=False, errors=SimpleNamespace(record=lambda *_, **__: None),
            clock=lambda: self.now, character='aster', memory=Memory(self.db),
            consent=SimpleNamespace(snapshot=lambda: (self.permissions, 0)), muted=False,
            observation_paused=lambda: False, character_voice_enabled=True, speech=None, registry=Registry(),
            attention=None, spatial=SimpleNamespace(running=lambda: []),
            history_retention=lambda: None,
            characters=SimpleNamespace(body=lambda cid: SimpleNamespace(root=root / 'no-package'), motion_titles=lambda cid: {}))
        self.switches = patch.dict(plugins.resolved, dict.fromkeys(plugins.DEFAULTS, False))
        self.switches.start()
        self.addCleanup(self.switches.stop)
        self.at = self.now
        self.history = History(self.db, clock=lambda: self.at, character_id="birch")
        activity = open_activity(root / 'activity.sqlite')
        self.addCleanup(activity.close)
        self.trace = TraceStore(activity, 1, clock=lambda: self.at, retention=lambda: None)
        runs = RunStore(root / 'runs.sqlite')
        self.addCleanup(runs.close)
        self.server.character_agent = SimpleNamespace(store=runs, workspace=None)
        self.server.trace, self.server.desk = self.trace, DeskLog(self.db, clock=lambda: self.at)
        self.attention = AttentionStore(root / 'attention.sqlite', Blacklist(root / 'blacklist.json'),
                                        clock=lambda: self.at)
        self.addCleanup(self.attention.close)
        self.server.attention = self.server.tally = self.attention

    def brief(self):
        return brief_day(self.server, self.day, self.now)

    def clock(self, hours, day=0):
        return self.start + day * 86400 + hours * 3600

    def test_the_days_memories_leave_out_one_drawn_from_an_episode_the_lists_hide_until_they_let_it(self):
        lists = Blacklist(self.tmp_root / 'blacklist.json')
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

    def test_a_range_totals_the_memories_and_the_cost_of_each_day(self):
        self.server.memory.clock = lambda: self.at
        meter = UsageMeter(self.db, clock=lambda: self.at)
        self.at = self.clock(10, day=-1)
        meter.record('gateway-model', 'mouth', SimpleNamespace(input_tokens=1_000_000), provider='compatible')
        yesterday_cost = meter.today()['cost_usd'] + meter.today()['estimated_usd']
        self.at = self.clock(10)
        self.server.memory.add('周末在写长篇日记', 'asserted_by_user')
        meter.record('m', 'mouth', SimpleNamespace(input_tokens=1, output_tokens=1), cost_usd=0.5)
        meter.record('gateway-model', 'character_agent', SimpleNamespace(input_tokens=1_000_000), provider='compatible')
        today_cost = meter.today()['cost_usd'] + meter.today()['estimated_usd']
        body = brief_range(self.server, self.day - timedelta(days=1), self.day, self.now)
        self.assertEqual([(d['total']['mem'], d['total']['cost']) for d in body['days']],
                         [(0, yesterday_cost), (1, today_cost)])
        cost = self.brief()['items']['cost']
        self.assertAlmostEqual(cost['today'], today_cost)
        self.assertAlmostEqual(cost['avg7'], yesterday_cost / 7)

    def test_the_brief_labels_costs_by_the_day_they_were_recorded(self):
        languages = Path(__file__).resolve().parents[3] / 'protocol' / 'i18n'
        for language, basis in (('zh-Hans', '记账日'), ('en', 'date recorded'), ('ja', '記録日')):
            with self.subTest(language=language):
                overview = json.loads((languages / language / 'overview.json').read_text(encoding='utf-8'))
                self.assertIn(basis, overview['stats']['kpi']['cost'].lower())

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
        self.attention.blacklist.add('titles', 'Bank')
        self.assertEqual(self.brief()['focus']['apps'], [{'name': 'Notes', 'minutes': 1}])

    def test_a_right_click_that_opened_the_wheel_is_no_touch(self):
        for kind in ('pat', 'wheel', 'wheel'):
            self.db.execute('INSERT INTO desk_log (kind, at) VALUES (?, ?)', (kind, self.clock(9)))
        self.assertEqual(self.brief()['her']['touch'], {'pat': 1, 'pinch': 0, 'drag': 0, 'splash': 0})

    def test_a_package_whose_action_list_cannot_be_read_leaves_the_day_with_the_clips_ids(self):
        root = self.tmp_root / 'package'
        (root / 'animation').mkdir(parents=True)
        self.server.characters.body = lambda _: SimpleNamespace(root=root)
        for broken in ('{"actions":', '[]', '{"actions": null}', '{"actions": [{"name": "x"}]}',
                       '{"actions": [{"id": "a", "name": "n", "clips": 3}]}'):
            with self.subTest(broken=broken):
                (root / 'animation' / 'actions.json').write_text(broken, encoding='utf-8')
                self.assertEqual(self.brief()['her']['touch']['pat'], 0)

    def test_with_the_daily_brief_off_the_day_still_shows_what_is_stored(self):
        self.server.memory.clock = lambda: self.clock(9)
        self.server.memory.add('喜欢乌龙茶', 'asserted_by_user')
        self.attention.db.execute("INSERT INTO rollup VALUES (?, 8, 'her:sit', 600)", (self.day.isoformat(),))
        body = self.brief()
        self.assertEqual(([m['text'] for m in body['memories']], body['her']['states']['sit']), (['喜欢乌龙茶'], 10))

    def test_do_not_disturb_can_have_started_more_than_a_week_ago(self):
        plugins.resolved.update(screen_awareness=True)
        for day, until in ((-9, None), (-8, self.clock(10, -8))):
            self.at = self.clock(9, day)
            self.trace.emit('quiet.changed', new_trace_id(), attrs={'on': True, 'until': until and wall(until)})
            self.trace.flush()
            with self.subTest(until=until):
                expected = [] if until else [{'start': self.start, 'end': self.now}]
                self.assertEqual(self.brief()['focus']['quiet'], expected)

    def test_do_not_disturb_is_one_span_from_its_start_to_its_end(self):
        plugins.resolved.update(screen_awareness=True)
        for hours, on, until in ((-1, True, 1), (2, True, None), (3, True, 5), (4, False, None), (6, True, None)):
            self.at = self.clock(hours)
            self.trace.emit('quiet.changed', new_trace_id(), attrs={'on': on, 'until': until and wall(self.clock(until))})
        self.trace.flush()
        self.assertEqual(self.brief()['focus']['quiet'], [
            {'start': self.clock(a), 'end': self.clock(b)} for a, b in ((0, 1), (2, 4), (6, 12))])

    def test_a_resumed_job_keeps_each_days_files(self):
        plugins.resolved.update(personal_agent=True)
        jobs = JobStore(self.server.memory, clock=lambda: self.at)
        runs = self.server.runs = self.server.character_agent.store
        files = {}
        self.server.character_agent.workspace = SimpleNamespace(written=lambda ids: {i: files[i] for i in ids if i in files})
        self.at = self.clock(9)
        job = jobs.submit('Report', {'user_request': 'Write a report'})['job_id']
        for day, name in enumerate(('first.pdf', 'second.xlsx')):
            self.at = self.clock(9, day)
            if day:
                jobs.resume(job)
            run = jobs.claim()['run_id']
            runs.begin(run, 'topic', 'aster', day)
            runs.finish(run, 'completed')
            files[run] = [{'path': name}]
            jobs.settle(job, 'succeeded')
        self.now = self.clock(12, 1)
        self.assertEqual(self.brief()['done'][0]['files'], ['first.pdf'])
        self.assertEqual(brief_day(self.server, self.day + timedelta(days=1), self.now)['done'][0]['files'], ['second.xlsx'])

    def test_a_resumed_job_does_not_lend_its_failure_to_an_earlier_run(self):
        plugins.resolved.update(personal_agent=True)
        jobs = JobStore(self.server.memory, clock=lambda: self.at)
        self.at = self.clock(9)
        first = jobs.submit('Report', {'user_request': 'Write a report'})
        jobs.claim()
        jobs.settle(first['job_id'], 'failed', {'error': 'unavailable'})
        self.at = self.clock(9, 1)
        jobs.resume(first['job_id'])
        jobs.claim()
        jobs.settle(first['job_id'], 'failed', {'error': 'timeout'})
        self.now = self.clock(12, 1)
        [error] = self.brief()['errors']
        self.assertEqual((error['run_id'], error['reason']), (first['run_id'], None))
        self.at = self.clock(9)
        self.trace.emit('turn.settled', new_trace_id(), turn_id=first['run_id'], status='failed',
                        attrs={'state': 'failed', 'error_code': 'unavailable'})
        self.trace.flush()
        self.assertEqual([(e['run_id'], e['reason']) for e in self.brief()['errors']], [(first['run_id'], 'unavailable')])

    def test_a_failed_run_only_accounts_for_its_own_job_event(self):
        plugins.resolved.update(personal_agent=True)
        jobs = JobStore(self.server.memory, clock=lambda: self.at)
        runs = self.server.character_agent.store
        self.at = self.clock(9)
        first = jobs.submit('Report', {'user_request': 'Write a report'})
        run = jobs.claim()['run_id']
        runs.begin(run, 'topic', 'aster', 0)
        with patch('time.time', return_value=self.at):
            runs.finish(run, 'failed', result={'error': 'timeout'})
        jobs.settle(first['job_id'], 'failed', {'error': 'timeout'})
        self.at = self.clock(10)
        second = jobs.resume(first['job_id'])
        jobs.claim()
        jobs.settle(first['job_id'], 'failed', {'reason': 'unavailable'})
        self.assertEqual([(e['run_id'], e['reason']) for e in self.brief()['errors']],
                         [(run, 'timeout'), (second['run_id'], 'unavailable')])

    def test_an_old_day_lists_each_task_it_counts_on_the_day_it_finished_once(self):
        plugins.resolved.update(personal_agent=True, coding_sessions=True)
        self.permissions['agent_sessions'] = True
        self.now = self.clock(12, day=21)

        def task(ident, day, hour):
            self.db.execute("INSERT INTO tasks (task_id,target,cwd,title,mode,state,created_at,updated_at,result_json)"
                            " VALUES (?,'character','/w',?,'read_only','succeeded',0,?,?)",
                            (ident, f'任务 {ident}', self.now, json.dumps({'run_id': f'run-{ident}'})))
            self.db.execute("INSERT INTO task_events (task_id,seq,kind,at) VALUES (?,1,'succeeded',?)", (ident, self.clock(hour, day)))
        for n in range(6):
            task(f'old{n}', 0, 8 + n)
        for n in range(60):
            task(f'new{n}', 20, n / 4)
        self.db.execute("INSERT INTO personal_deliveries (delivery_id,canonical_task_id,run_id,character_id,generation,state,outcome,"
                        "verification_source,title,payload,produced_at) VALUES ('d','job:j','run-old0','aster',1,'produced','succeeded',"
                        "'automatic_checks','周报',?,0)", (json.dumps({'artifacts': [{'path': 'out/周报.xlsx'}]}),))
        def job(ident, *runs, payload='{}'):
            """runs: the hour of each run's end."""
            self.db.execute("INSERT INTO personal_jobs (job_id,title,state,run_id,payload,result,created_at,updated_at) VALUES (?,?,'succeeded',?,?,?,0,?)",
                            (ident, f'后台 {ident}', f'run-{ident}', payload, '{"reply":"好了"}', self.now))
            for seq, hour in enumerate(runs, 1):
                self.db.execute("INSERT INTO personal_job_events (event_id,job_id,seq,state,at) VALUES (?,?,?,'succeeded',?)",
                                (f'{ident}-{seq}', ident, seq, self.clock(hour)))
        job('words', 14, 15)
        job('filed', 16)
        task('character-bg-filed', 0, 16)  # an earlier version kept a task of a job's run too
        self.db.execute("INSERT INTO personal_job_runs (job_id,run_id,generation,created_at) VALUES ('filed','bg-filed',0,0)")
        job('coded', 20, payload='{"engine":"codex"}')
        for ident, origin in (('own:1', 'coded'), ('own:2', None)):
            self.db.execute("INSERT INTO own_sessions (session_id, origin, target, cwd, title, state, started_at, updated_at)"
                            " VALUES (?, ?, 'codex', '/w', '修测试', 'done', ?, ?)", (ident, origin, self.clock(18), self.clock(19)))
        body = self.brief()
        self.assertEqual((body['items']['done']['today'], len(body['done'])), (10, 10))
        self.assertEqual(body['done'][0], {'id': 'old0', 'title': '任务 old0', 'at': self.clock(8), 'files': ['周报.xlsx']})
        self.assertEqual([d['id'] for d in body['done'][-2:]], ['own:2', 'coded'])
        self.assertEqual([(d['id'], d['at']) for d in body['done'][6:8]], [('words', self.clock(15)), ('filed', self.clock(16))])
        plugins.resolved.update(personal_agent=False, coding_sessions=False)
        self.assertEqual(self.brief()['done'], [])

    def test_a_topic_on_two_days_counts_only_that_days_turns(self):
        plugins.resolved.update(light_ai=True)
        self.server.character = 'birch'
        turn = dict(source='text', character_id='birch', persona_revision='1', user_text='周报怎么写', reply='好', state='completed')
        for n, at in enumerate((self.clock(23.9, day=-1), self.clock(9), self.clock(10))):
            self.history.record(turn_id=f't{n}', started_at=at, **turn)
        self.history.record(turn_id='going', started_at=self.clock(11), unfinished=True, **turn)
        [talk] = self.brief()['talks']
        self.assertEqual((talk['title'], talk['at'], talk['turns']), ('周报怎么写', self.clock(9), 2))
        self.db.execute('UPDATE conversations SET archived=1')
        self.assertEqual(self.brief()['talks'], [])
        self.db.execute('UPDATE conversations SET archived=0')
        plugins.resolved.update(light_ai=False)
        self.assertEqual(self.brief()['talks'], [])

    def test_what_a_bot_said_through_her_is_in_no_report(self):
        self.server.speech = object()
        self.at = self.clock(11)
        for ident, source in (('hers', 'text'), ('bots', 'pilot')):
            self.history.record(turn_id=ident, source=source, character_id='birch', persona_revision='1', user_text='你好', reply='',
                                state='failed', started_at=self.at)
            self.trace.emit('speech.finished', new_trace_id(), turn_id=ident, attrs={'total_samples': SAMPLE_RATE * 60})
            self.trace.emit('turn.settled', new_trace_id(), turn_id=ident, status='failed', attrs={'error_code': 'pilot_failed'})
        report = self.brief()
        self.assertEqual([error['turn_id'] for error in report['errors']], ['hers'])
        self.assertEqual(report['items']['voice']['today'], 60)
        self.assertEqual(brief_range(self.server, self.day, self.day, self.now)['days'][0]['total']['err'], 1)

    def test_an_error_of_a_coding_session_names_no_reason_it_does_not_know(self):
        plugins.resolved.update(coding_sessions=True)
        self.permissions['agent_sessions'] = True
        self.db.execute("INSERT INTO own_sessions (session_id, target, cwd, title, state, started_at, updated_at)"
                        " VALUES ('own:1', 'codex', '/w', '修测试', 'error', ?, ?)", (self.clock(8), self.clock(9)))
        self.server.registry.outcomes.append({'ts': self.clock(10), 'source': 'claude', 'session_id': 'A', 'kind': 'error'})
        self.assertEqual({(e['kind'], e['title'], e['reason']) for e in self.brief()['errors']},
                         {('session', '修测试', None), ('session', None, None)})

    def test_masks_are_recorded_by_kind_and_count_only_in_one_event_a_minute(self):
        from brain.egress import EgressPolicy
        from daemon.switches import SwitchesMixin
        self.permissions['screenshots'] = True
        shell = SimpleNamespace(_trace=lambda kind, trace_id, **fields: self.trace.emit(kind, trace_id, **fields))
        egress = EgressPolicy()
        egress.on_masked = lambda counts: SwitchesMixin.egress_masked(shell, counts)
        checked = lambda: [e for e in trace_events(self.trace) if e['kind'] == 'egress.checked']  # noqa: E731
        self.at = self.clock(8)
        egress.observed('mail a@example.com or b@example.com, key sk-ant-abcdefabcdef')
        egress.observed('nothing here')
        [first] = checked()  # which stores it
        self.assertEqual(first['attrs'], {'result': 'pass', 'category': 'email', 'redactions': 3,
                                          'kinds': {'key': 1, 'email': 2}})
        for second in (20, 59):
            self.at = self.clock(8) + second
            egress.observed('key sk-ant-abcdefabcdef and sk-ant-fedcbafedcba')
        [whole] = checked()
        self.assertEqual(whole, {**first, 'attrs': {'result': 'pass', 'category': 'key', 'redactions': 7,
                                                    'kinds': {'key': 5, 'email': 2}}})
        turn = new_trace_id()
        traced = TURN_TRACE.set(turn)
        egress.observed('mail c@example.com')
        egress.observed('mail d@example.com')
        TURN_TRACE.reset(traced)
        self.at = self.clock(8) + 60
        egress.observed('mail e@example.com')
        self.assertEqual([(e['trace_id'] == turn, e['attrs']['redactions']) for e in checked()], [(False, 7), (True, 2), (False, 1)])
        self.assertNotIn('example', json.dumps(trace_events(self.trace)))
        body = self.brief()
        self.assertEqual(body['items']['mask']['today'], 10)
        self.assertEqual(body['masked'], [{'key': 'key', 'count': 5}, {'key': 'email', 'count': 5}])
        self.trace.clear()
        egress.observed('mail f@example.com')
        self.assertEqual([e['attrs']['redactions'] for e in checked()], [1])

    def test_a_repeating_reminder_stays_in_the_day_at_each_time_it_came_due_until_it_is_deleted(self):
        self.now = self.clock(8)
        timed = Timed(self.db, clock=lambda: self.now)
        ident = timed.add('吃药', clock='09:00')['id']
        listed = lambda: [(r['title'], r['at'], r['state']) for r in self.brief()['reminders']]  # noqa: E731

        def comes_due(hours):
            self.now = self.clock(hours)
            [item] = timed.due()[0]
            self.assertEqual(listed()[-1], ('吃药', self.now, 'due'))
            return item
        timed.told(comes_due(9), pending=True)
        self.assertEqual(listed(), [('吃药', self.clock(9), 'due')])
        timed.snooze(ident, self.clock(10))
        self.assertEqual(listed(), [('吃药', self.clock(9), 'done'), ('吃药', self.clock(10), 'on')])
        timed.told(comes_due(10))
        timed.complete(ident)
        self.now = self.clock(12)
        self.assertEqual(listed(), [('吃药', self.clock(9), 'done'), ('吃药', self.clock(10), 'done')])
        self.now = self.clock(12, day=3)
        self.assertEqual(len(timed.due()[1]), 1)
        self.day += timedelta(days=1)
        self.start = self.clock(0, day=1)
        self.assertEqual(listed(), [('吃药', self.clock(9), 'missed')])
        timed.delete(ident)
        self.assertEqual(listed(), [])
        self.assertEqual(self.db.execute('SELECT * FROM idempotency_receipts').fetchall(), [])

    def test_a_reminder_cancelled_before_the_lists_were_merged_is_not_told_as_reminded(self):
        path = self.tmp_root / 'old.sqlite'
        with closing(sqlite3.connect(path)) as db, db:
            old_entries(db)
            db.execute('PRAGMA user_version = 3')
        db = open_store(path, merge=merge)
        self.addCleanup(db.close)
        self.server.memory = Memory(db)
        found = lambda day: {r['title'].split()[1] for r in brief_day(self.server, date(2026, 11, day), self.now)['reminders']}  # noqa: E731
        self.assertEqual((found(4), found(6)), ({'done', 'missed'}, {'once', 'daily', 'weekdays'}))

    def test_a_day_opens_up_to_29_days_back(self):
        for back, code in ((29, 200), (30, 400)):
            with self.subTest(back=back):
                first = self.day - timedelta(days=back)
                self.assertEqual(support.fetch(self.server, 'GET', f'/brief/day?date={first}')[0], code)
                self.assertEqual(support.fetch(self.server, 'GET', f'/brief/range?from={first}&to={self.day}')[0], code)

    def test_without_screen_awareness_the_day_keeps_her_stances_and_clips_and_no_screen_data(self):
        plugins.resolved.update(daily_brief=True)
        code = {'app': 'Code', 'bundle_id': 'com.microsoft.VSCode', 'pid': 1, 'window_id': 2, 'title': 'x'}
        for n in range(601):
            self.attention.ingest({'ts': self.clock(8) + n, 'front': code, 'mouse': None, 'idle_s': 0.0,
                                   'locked': False, 'asleep': False, 'secure_input': False}, absent=False)
            if n % 60 == 0:
                self.attention.her(self.clock(8) + n, 'sit')
        self.attention.clip(self.clock(8), 'wave', 2.0)
        for attention in (self.attention, None):  # None: a start with it off
            with self.subTest(attention=attention):
                self.server.attention = attention
                body = self.brief()
                self.assertEqual((body['her']['states']['sit'], body['her']['state_hours']['sit'][8]), (10, 10))
                self.assertEqual([(c['key'], c['plays']) for c in body['her']['clips']], [('wave', 1)])
                self.assertFalse(body['focus']['enabled'])
                _, week = support.fetch(self.server, 'GET', f'/brief/range?from={self.day}&to={self.day}')
                self.assertEqual((week['states']['sit'], week['apps'], week['days'][0]['recorded'],
                                  week['days'][0]['total']['active_min']), (10, [], True, 0))

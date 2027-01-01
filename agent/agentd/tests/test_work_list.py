"""Her work over HTTP: one list from today's tables, the words and the stop it takes, its event, and the files of a chat turn."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import date
import json
from pathlib import Path
import shutil
import sys
import threading
import time
import unittest
from unittest.mock import patch
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.engine import HARNESSES
from character_agent.integration import CharacterAgentController
from character_agent.services.memory_pipeline import MemoryPipeline
from daemon.announce import told_id
from daemon.line import Message
from daemon.start_storage import make_coding_tasks_jobs
from infra import plugins
from infra.schema import load, problems
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from observation.privacy import ConsentPolicy
from personal.brief_day import brief_day
from sessions.own import LOOK_ONLY, OwnSession
from support import HANG, fetch, old_delivery, old_task, until
from test_character_agent_runtime import FakeSession, chat
import test_work_tools

SCHEMAS = Path(__file__).resolve().parents[3] / 'protocol' / 'C6-agentd-api' / 'schemas'
STATES = {'queued': 'queued', 'approved': 'running', 'running': 'running', 'proposed': 'waiting', 'waiting_user': 'waiting',
          'succeeded': 'done', 'needs_review': 'done', 'accepted': 'done', 'rejected': 'done', 'failed': 'failed',
          **dict.fromkeys(('cancelled', 'interrupted', 'denied', 'expired', 'returned', 'verifying'), 'stopped')}
OPEN = ('queued', 'running', 'waiting')


class WorkListCase(unittest.TestCase):
    setUp, factory, settled = (getattr(test_work_tools.WorkToolTests, name) for name in ('setUp', 'factory', 'settled'))
    tool, start, manage, working, delete_topic, worker = (getattr(test_work_tools.WorkToolTests, name) for name in (
        'tool', 'start', 'manage', 'working', 'delete_topic', 'worker'))

    def call(self, method, path, body=None, *, status=None, reply=None):
        """The answer, which fits the schema reply names."""
        code, value = fetch(self.server, method, path, body)
        self.assertEqual(code, status or (200 if method == 'GET' or path.endswith('/opened') else 202), value)
        if reply: self.assertEqual(list(problems(load(SCHEMAS / reply), value)), [])
        return value

    def works(self, query=''):
        return self.call('GET', '/work' + query, reply='work.json')['work']

    def work(self, ident):
        return next(work for work in self.works() if work['id'] == ident)

    def events(self):
        return [item['data'] for item in self.server.feed.since(0) if item['event'] == 'work']

    @staticmethod
    def write_report(session, prompt, options):
        yield from session.use(options, 'artifact_write', {'path': 'report.md', 'content': '周报'})
        yield {'type': 'result', 'success': True, 'text': '写好了。', 'usage': {}}

    def report(self, title='周报', scope_id=None, conversation_id=None):
        """A background job that wrote report.md and is done."""
        self.script = self.write_report
        job = self.controller.submit_job(title, '写周报', '写周报', scope_id, conversation_id=conversation_id)
        until(self, lambda: any(event['id'] == job['job_id'] and event['state'] == 'done' for event in self.events()), HANG)
        return job

    def written(self, text='写一份周报'):
        """A chat turn that wrote report.md: its run id."""
        def replied(session, prompt, options):
            item = {'item_id': 'reply', 'kind': 'assistant_text', 'phase': 'final'}
            yield {'type': 'item', **item, 'status': 'started'}
            yield {'type': 'text_delta', **item, 'status': 'delta', 'text': '写好了。'}
            yield from self.write_report(session, prompt, options)
        self.script = replied
        _, value = self.server.say(Message(text))
        self.settled()
        return value['run_id']

    def wrote_with_its_own_tool(self, file):
        """A chat turn whose engine tells that it wrote file: its run id."""
        def script(session, prompt, options):
            yield {'type': 'files', 'files': [str(file)]}
            yield {'type': 'result', 'success': True, 'text': '写好了。', 'usage': {}}
        self.script = script
        _, value = self.server.say(Message('写三种水果'))
        self.settled()
        return value['run_id']

    def files_with(self, word):
        """The database files that still hold a word."""
        return [path.name for path in self.root.rglob('*.sqlite*') if word.encode() in path.read_bytes()]

    def session(self, **values):
        """A coding session the user began, that said something."""
        manager, session = self.server.sessions, OwnSession('codex', str(self.project), '修断线')
        vars(session).update(values)
        manager.sessions[session.session_id] = session
        manager.add_line(session, 'agent', '改好了，测试通过。')
        return session

    def coding(self, *, once=False):
        """Work of Codex that runs, and its session."""
        ident = self.start(engine='codex', folder=str(self.project))['work_id']
        for card in self.server.broker.pending():
            self.server.broker.decide(card['request_id'], card['generation'], 'allow', mode=None if once else 'read_only')
        return ident, self.worker(ident)

    def ends(self, session, text='改好了，测试通过。'):
        self.server.sessions.add_line(session, 'agent', text)
        self.server.sessions.turn_ended(session, 'completed', text, run=session.run)


class OldRowsTest(WorkListCase):
    """A store with rows of every kind and state that any version left."""

    def fill(self):
        """The id of a conversation beside the active one, once agentd started with the rows."""
        db, runs, character = self.db, self.controller.store, self.server.character
        topic, other = self.server.history.conversations.active, 'f' * 32
        self.expected = {}

        def task(ident, target, state, at, **values):
            db.execute('INSERT INTO tasks(task_id,target,cwd,title,mode,state,created_at,updated_at,result_json,requested_by) '
                       "VALUES(?,?,?,?,'read_only',?,?,?,?,?)", (ident, target, '/tmp/x', values.get('title', ident), state, at, at + 5,
                                                                 values.get('result'), values.get('requested_by')))

        def job(ident, state, at, result=None, title=None, conversation=topic):
            db.execute('INSERT INTO personal_jobs(job_id,title,state,run_id,payload,result,created_at,updated_at,conversation_id) '
                       'VALUES(?,?,?,?,?,?,?,?,?)', (ident, ident if title is None else title, state, 'bg-' + ident,
                                                     json.dumps({'user_request': 'x', 'instruction': 'x', 'character_id': character, 'scope_id': None}),
                                                     result and json.dumps(result), at, at + 5, conversation))
            db.execute('INSERT INTO personal_job_runs VALUES(?,?,0,?,?,NULL,?,0)', (ident, 'bg-' + ident, conversation, character, at))

        def run(ident, task_id, conversation=topic, who=character, state='completed'):
            runs.begin(ident, conversation, who, 0, delivery_eligible=True)
            if state != 'running': runs.finish(ident, state, task_id=task_id)
            runs.db.execute('UPDATE character_runs SET task_id=?,started_at=?,ended_at=? WHERE run_id=?',
                            (task_id, at, None if state == 'running' else at + 5, ident)); runs.db.commit()
        with db.lock:
            at = 100.0
            for state, shown in STATES.items():
                for target in ('character', 'claude', 'codex'):
                    # A start ends a chat's task that was not yet running.
                    if state == 'queued' or target == 'character' and state in ('proposed', 'approved'): continue
                    ident = f'character-{state}' if target == 'character' else f'{target}-{state}'
                    task(ident, target, state, at)  # three rows of one moment
                    if target == 'character' and state != 'rejected':  # one whose run was kept no longer
                        run(state, ident, state=state if state in ('running', 'waiting_user') else 'completed')
                    # What agentd's end cut off is stopped once it starts again.
                    self.expected[ident] = 'stopped' if shown == 'running' or shown == 'waiting' and target != 'character' else shown, at
                at += 10
            for state in ('queued', 'running', 'waiting_user', 'succeeded', 'failed', 'cancelled', 'interrupted', 'needs_review'):
                ident = 'job-' + state
                job(ident, state, at, {'reason': 'shutdown'} if state == 'interrupted' else None if state in OPEN else {'reply': '好了'})
                self.expected[ident] = STATES[state], at
                at += 10
            # What a job wrote is a task too, which is no work of its own; so is the task of a chat a job took over.
            task('character-bg-job-succeeded', 'character', 'succeeded', at); run('bg-job-succeeded', 'character-bg-job-succeeded')
            task('character-over', 'character', 'waiting_user', at); run('over', 'character-over', state='waiting_user')
            job('job-over', 'queued', at)
            db.execute("UPDATE personal_jobs SET payload=json_set(payload,'$.resume_run_id','over') WHERE job_id='job-over'")
            self.expected['job-over'] = 'queued', at
            job('job-taken-back', 'succeeded', at, {'reply': ''}, title='', conversation=other)
            db.execute('INSERT INTO personal_deliveries(delivery_id,canonical_task_id,run_id,job_id,character_id,generation,state,outcome,'
                       "verification_source,title,payload,produced_at,redacted) VALUES('d','job:job-taken-back','bg-job-taken-back',"
                       "'job-taken-back',?,0,'accepted','accepted','user','','{}',?,1)", (character, at))
            self.expected['job-taken-back'] = 'done', at
            task('character-else', 'character', 'succeeded', at); run('else', 'character-else', who='another')
            self.expected['character-else'] = 'done', at
            db.commit()
        make_coding_tasks_jobs(db)
        session = self.session(state='idle', started_at=at, updated_at=at + 5)
        self.expected[session.session_id] = 'done', at
        return other

    def test_every_piece_is_listed_once_the_open_ones_first_whatever_the_page_size(self):
        self.fill()
        rows = self.works('?limit=100')
        self.assertEqual({row['id']: (row['state'], row['created_at']) for row in rows}, self.expected)
        self.assertEqual(len(rows), len(self.expected))
        keys = [(row['state'] not in OPEN, -(row['ended_at'] if row['ended_at'] else row['created_at']), row['id']) for row in rows]
        self.assertEqual(keys, sorted(keys))
        for limit in (1, 3, 7):
            seen, cursor = [], None
            while True:
                page = self.call('GET', f'/work?limit={limit}' + (f'&cursor={quote(cursor)}' if cursor else ''), reply='work.json')
                seen += page['work']; cursor = page['next_cursor']
                self.assertLessEqual(len(page['work']), limit)
                if cursor is None: break
            self.assertEqual(seen, rows)

    def test_old_rows_say_why_they_stopped_and_give_nothing_of_what_was_taken_back(self):
        self.fill()
        rows = {row['id']: row for row in self.works('?limit=100')}
        self.assertEqual({ident: rows[ident]['reason'] for ident in ('codex-denied', 'claude-expired', 'codex-interrupted', 'claude-verifying',
                                                                     'job-interrupted', 'codex-succeeded', 'character-cancelled')},
                         {'codex-denied': 'denied', 'claude-expired': 'expired', 'codex-interrupted': 'process_restarted', 'claude-verifying': 'process_restarted',
                          'job-interrupted': 'shutdown', 'codex-succeeded': None, 'character-cancelled': None})
        gone = rows['job-taken-back']
        self.assertEqual((gone['withdrawn'], gone['title'], gone['summary'], gone['files']), (True, '', '', []))
        self.assertEqual((rows['job-succeeded']['summary'], rows['job-succeeded']['withdrawn'], rows['job-needs_review']['summary']), ('好了', False, '好了'))
        self.assertEqual((rows['codex-running']['engine'], rows['character-running']['engine'], rows['character-running']['run_id']),
                         ('codex', None, 'running'))

    def test_what_a_coding_engine_did_before_goes_on_in_its_session_and_is_not_told_again(self):
        self.controller.workspace.allow_folder(str(self.project), 'read_only')
        topic, at = self.server.history.conversations.active, time.time()
        asked = {'kind': 'agent', 'run_id': 'chat-run', 'character_id': self.server.character, 'conversation_id': topic,
                 'added': [{'run_id': 'said', 'text': '标题改成蓝色'}]}
        topics = {'gone': None, 'told': topic, 'untold': topic}  # the user deleted the conversation of one
        for ident in topics:
            asked['conversation_id'] = topics[ident] or 'deleted'
            session = self.session(origin=ident)
            self.server.sessions.add_line(session, 'user', '修断线'); self.server.sessions.add_line(session, 'agent', '改好了。')
            with self.db.lock:
                self.db.execute("INSERT INTO tasks(task_id,target,cwd,title,mode,state,created_at,updated_at,requested_by) "
                                "VALUES(?,'codex',?,'修断线','read_only','succeeded',?,?,?)", (ident, str(self.project), at, at, json.dumps(asked)))
                for seq, kind in enumerate(('proposed', 'approved', 'running', 'succeeded'), 1):
                    self.db.execute('INSERT INTO task_events VALUES(?,?,?,?,?)', (ident, seq, kind, at, '{"once": false}' if kind == 'approved' else None))
                if ident == 'told': self.db.execute("INSERT INTO personal_delivery_events VALUES(?,0,'told',1,'role')", (told_id(f'told-{round(at * 1000)}'),))
                self.db.commit()
        for _ in range(2): make_coding_tasks_jobs(self.db)  # at every start
        self.assertEqual([self.db.execute('SELECT COUNT(*) FROM ' + table).fetchone()[0] for table in ('tasks', 'task_events', 'personal_jobs')], [0, 0, 3])
        self.assertEqual([(row['id'], row['state'], row['engine'], row['session_id'], row['summary'], row['conversation_id'], row['started_at'])
                          for row in self.works()], [(ident, 'done', 'codex', self.server.sessions.of_job(ident).session_id, '改好了。', topics[ident], at)
                                                     for ident in topics])
        self.assertEqual([work['job_id'] for work in self.server._ended_work()], ['untold'])
        self.manage('send', said='再测一次', work_id='told')
        session = self.server.sessions.of_job('told')
        until(self, lambda: session.backend and session.backend.sent == ['标题改成蓝色\n再测一次' + LOOK_ONLY], HANG)

    def test_what_an_earlier_version_told_reads_as_before_and_is_not_told_again(self):
        job, run_id = self.report(), self.written()
        new = {row['id']: row for row in self.works()}
        runs = {'job:' + job['job_id']: job['run_id'], 'task:character-' + run_id: run_id}
        for work_id, run in runs.items():  # its task and its delivery, beside what is kept of it now
            title, [file] = new[work_id.partition(':')[2]]['title'], self.controller.workspace.run_artifacts(run)
            old_task(self.db, 'character-' + run, title)
            old_delivery(self.db, run, work_id, title, '写好了。', [{**file, 'opened_at': 1}])
        rows = {row['id']: row for row in self.works()}
        self.assertEqual({ident: (row['title'], row['state'], row['summary'], [file['opened'] for file in row['files']]) for ident, row in rows.items()},
                         {ident: (row['title'], 'done', '写好了。', [True]) for ident, row in new.items()})
        self.assertEqual(self.server._ended_work(), [])
        later = self.report('下一份')
        self.assertEqual([work['title'] for work in self.server._ended_work()], ['下一份'])
        self.controller.jobs.store.told(later['job_id'], later['run_id'])
        self.assertEqual(self.server._ended_work(), [])

    def test_a_conversation_lists_its_own_work_and_the_tool_only_hers(self):
        other = self.fill()
        topic = self.server.history.conversations.active
        self.assertEqual([row['id'] for row in self.works('?conversation_id=' + other)], ['job-taken-back'])
        mine = self.works('?limit=100&conversation_id=' + topic)
        self.assertEqual({row['conversation_id'] for row in mine}, {topic})
        self.assertIn('character-succeeded', {row['id'] for row in mine}); self.assertIn('job-queued', {row['id'] for row in mine})
        hers = {work['work_id'] for work in self.manage('read')['works']}
        self.assertNotIn('character-else', hers); self.assertNotIn('job-taken-back', hers)
        self.assertFalse([ident for ident in hers if ident.startswith('own:')])

    def test_with_tasks_off_the_sessions_the_user_began_stay_and_take_words_and_a_stop(self):
        session = self.session()
        with patch.dict(plugins.resolved, personal_agent=False, coding_sessions=True), patch.object(self.controller, 'jobs', None):
            self.assertEqual([(work['id'], work['title'], work['state']) for work in self.works()], [(session.session_id, '修断线', 'done')])
            path = f'/work/{session.session_id}'
            self.assertEqual(self.call('POST', path + '/send', {'text': '再测一次'}), {'id': session.session_id, 'sent': 'resumed'})
            self.assertEqual(self.call('POST', path + '/stop', {}), {'id': session.session_id, 'stopped': True})
            self.assertEqual((session.backend.sent, session.backend.interrupted), (['再测一次' + LOOK_ONLY], 1))
            self.call('POST', '/work/job-queued/stop', {}, status=404)
            self.assertEqual(self.call('POST', '/work', {'title': '周报', 'text': '写周报'}, status=409), {'error': 'plugin_off'})
        with patch.dict(plugins.resolved, personal_agent=False, coding_sessions=False):
            self.call('GET', '/work', status=409)

    def test_a_query_it_does_not_know_is_refused(self):
        page = self.call('GET', '/work')
        for query, error in (('character_id=a', 'invalid_query'), ('limit=0', 'invalid_limit'), ('limit=101', 'invalid_limit'), ('limit=x', 'invalid_limit'),
                             ('cursor=nonsense', 'invalid_cursor'), ('cursor=W10=', 'invalid_cursor'),
                             ('cursor=eyJ2IjoxLCJzY29wZSI6WyJ3b3JrIixudWxsXSwiYWZ0ZXIiOltbXSwxLDJdfQ==', 'invalid_cursor')):
            with self.subTest(query):
                self.assertEqual(self.call('GET', '/work?' + query, status=400), {'error': error})
        self.assertEqual(page, {'work': [], 'next_cursor': None})
        self.assertEqual(self.call('GET', '/work/unknown/steps', status=404), {'error': 'unknown_work'})
        for action, body in (('send', {'text': 'x'}), ('stop', {}), ('opened', {'path': 'x'})):
            self.assertEqual(self.call('POST', '/work/unknown/' + action, body, status=404), {'error': 'unknown_work'})


class WorkItemTest(WorkListCase):
    def test_done_work_has_its_summary_its_files_and_whether_they_were_opened(self):
        job = self.report()
        [row] = self.works()
        [file] = row['files']
        self.assertEqual((row['id'], row['state'], row['summary'], file['path'], file['version'], file['opened']),
                         (job['job_id'], 'done', '写好了。', 'report.md', 1, False))
        self.assertEqual(Path(file['absolute_path']).read_text(encoding='utf-8'), '周报')
        self.assertLessEqual(row['created_at'], row['started_at']); self.assertLessEqual(row['started_at'], row['ended_at'])
        self.assertEqual(self.call('POST', f"/work/{job['job_id']}/opened", {'path': 'report.md'}, reply='ok.json'), {'ok': True})
        self.assertTrue(self.works()[0]['files'][0]['opened'])
        self.assertEqual(self.call('POST', f"/work/{job['job_id']}/opened", {'path': 'other.md'}, status=404), {'error': 'unknown_artifact'})
        steps = self.call('GET', f"/work/{job['job_id']}/steps", reply='work-steps.json')
        self.assertEqual(steps, {'run_ids': [job['run_id']], 'opening': None, 'steps': [], 'failed': None})

        def words_only(session, prompt, options):
            yield {'type': 'result', 'success': True, 'text': '不用改。', 'usage': {}}
        self.script = words_only
        self.call('POST', f"/work/{job['job_id']}/send", {'text': '再看一遍'})
        until(self, lambda: self.works()[0]['summary'] == '不用改。', HANG)
        [row] = self.works()
        [file] = row['files']  # of the last run that wrote any, which can still be put back
        self.assertEqual((file['path'], file['opened'], file['run_id'] == row['run_id']), ('report.md', True, False))
        self.assertEqual(self.call('POST', '/agent/artifacts/revert', {'run_id': file['run_id'], 'path': file['path'], 'expected_version': file['version']}, status=400)['error'], 'no_previous_version')

    def test_the_page_shows_how_she_understood_the_work_until_the_user_says_more(self):
        go = threading.Event()

        def script(session, prompt, options):
            for ident, text in (('opening', '按本周日报写一段话，我猜是给组长看的。'), ('later', '写到一半。')):
                item = {'item_id': ident, 'kind': 'assistant_text', 'phase': 'final'}
                yield {'type': 'text_delta', **item, 'status': 'delta', 'text': text}
                yield {'type': 'item', **item, 'status': 'completed'}
                yield {'type': 'item', 'item_id': 'tool-' + ident, 'kind': 'tool_call', 'name': 'Read', 'status': 'completed'}
            go.wait(HANG)
            yield {'type': 'result', 'success': True, 'text': '写好了。', 'usage': {}}
        self.script = script
        self.addCleanup(go.set)
        job = self.controller.submit_job('周报', '写周报', '写周报', None)
        opening = lambda: self.call('GET', f"/work/{job['job_id']}/steps", reply='work-steps.json')['opening']  # noqa: E731
        until(self, opening, HANG)
        self.assertEqual(opening(), '按本周日报写一段话，我猜是给组长看的。')
        with patch.object(self.controller.store, 'get', return_value=None):
            self.assertEqual(opening(), '按本周日报写一段话，我猜是给组长看的。', 'its run was deleted as the page was made')
        [scope] = self.server.memory.db.execute("SELECT json_extract(payload,'$.scope_id') FROM personal_jobs").fetchone()
        with patch('character_agent.services.work_list._revoked_scopes', return_value={scope}):
            self.assertIsNone(opening(), 'in a folder taken back')
        self.call('POST', f"/work/{job['job_id']}/send", {'text': '是给客户看的'})
        self.assertIsNone(opening())

    def test_a_chat_turn_s_work_says_what_it_left_undone_and_which_files_were_opened(self):
        run_id = self.written()
        with self.controller.store.lock:
            self.controller.store.db.execute("UPDATE character_runs SET result=json_set(result,'$.effects',json(?)) WHERE run_id=?",
                                             ('[{"tool":"desktop_act","state":"unknown","receipt":null}]', run_id)); self.controller.store.db.commit()
        for opened in (False, True, True):
            [row] = self.works()
            self.assertEqual((row['id'], row['title'], row['state'], [file['opened'] for file in row['files']]),
                             ('character-' + run_id, '写一份周报', 'done', [opened]))
            self.assertIn('没能确认做成', row['summary']); self.assertTrue(row['summary'].endswith('写好了。'))
            self.call('POST', f"/work/{row['id']}/opened", {'path': 'report.md'})

    def test_the_day_names_a_chat_s_work_done_or_failed_without_the_key_in_it(self):
        def failed(session, prompt, options):
            yield from session.use(options, 'artifact_write', {'path': 'report.md', 'content': '周报'})
            raise RuntimeError('boom')
        key = 'sk-ant-abcdefabcdef'
        self.written(f'用 {key} 写周报')
        self.script = failed
        self.server.say(Message(f'用 {key} 写月报')); self.settled()
        self.server.attention = AttentionStore(self.root / 'attention.sqlite', Blacklist(self.root / 'lists.json'))
        self.addCleanup(self.server.attention.close)
        until(self, lambda: self.server.trace.flush() or self.server.trace.db.execute(
            "SELECT 1 FROM trace_events WHERE kind='turn.settled' AND status='failed'").fetchone(), HANG)
        with patch.object(type(self.server), 'tally', self.server.attention):
            day = brief_day(self.server, date.today(), time.time())
        self.assertEqual([row['title'] for row in day['done']], ['用 [已遮蔽:密钥] 写周报'])
        self.assertEqual([(row['kind'], row['title'], row['reason']) for row in day['errors']], [('run', '用 [已遮蔽:密钥] 写月报', 'RuntimeError')])

    def test_opening_a_report_does_not_repeat_it_or_add_it_to_memory_again(self):
        def words_only(session, prompt, options):
            yield {'type': 'result', 'success': True, 'text': '[motion:wave|2]不用改。', 'usage': {}}
        job, run_id = self.report(), self.written()
        self.script = words_only
        words = self.controller.submit_job('想一想', '想一想', '想一想')
        until(self, lambda: self.work(words['job_id'])['state'] == 'done', HANG)
        self.assertEqual((self.work(words['job_id'])['summary'], self.work(words['job_id'])['files']), ('不用改。', []))
        ident = self.call('POST', f'/work/character-{run_id}/send', {'text': '再看一遍'})['id']
        until(self, lambda: self.work(ident)['state'] == 'done', HANG)
        learned = MemoryPipeline(self.controller).candidates()
        with patch.object(self.server, '_must_wait', return_value=False):
            for work in self.server._ended_work():
                self.assertTrue(self.server._tell_work(work)); self.settled()
        self.call('POST', f"/work/{job['job_id']}/opened", {'path': 'report.md'})
        self.assertEqual(self.server._ended_work(), [])
        self.assertCountEqual([row['id'] for row in self.works()], [job['job_id'], words['job_id'], ident])
        jobs = lambda found: [item for item in found if item['kind'] == 'role_task']  # noqa: E731
        self.assertEqual(jobs(MemoryPipeline(self.controller).candidates()), jobs(learned))

    def test_a_folder_taken_back_hides_what_work_in_it_made_and_keeps_its_name(self):
        scope = self.controller.workspace.allow_folder(str(self.project), 'read_only')
        job = self.report(scope_id=scope['scope_id'])
        alone = self.start(engine='codex', folder=str(self.project), changes_files=True)['work_id']
        [card] = self.server.broker.pending()
        self.server.broker.decide(card['request_id'], card['generation'], 'allow')
        self.ends(self.worker(alone))
        task, session = self.coding(); self.ends(session)
        def shown(ident):
            row = self.work(ident)
            return row['title'], bool(row['summary']), len(row['files']), row['withdrawn']
        self.assertEqual((shown(job['job_id']), shown(alone)), (('周报', True, 1, False), ('修断线', True, 0, False)))
        before = len(self.events())
        self.call('POST', f"/agent/scopes/{scope['scope_id']}/revoke", status=200)
        self.assertEqual((shown(job['job_id']), shown(alone)), (('周报', False, 0, True), ('修断线', True, 0, False)))
        self.assertEqual((self.work(task)['summary'], self.work(task)['withdrawn']), ('', True))
        self.assertEqual([event['id'] for event in self.events()[before:] if event['id'] in (None, job['job_id'], task)][-1], None)

    def test_words_taken_back_leave_neither_title_nor_summary_nor_files(self):
        fact, run = self.server.memory.add('张三的工资', 'asserted_by_user'), 'asked'
        self.controller.store.begin(run, self.server.history.conversations.active, self.server.character, 0)
        self.controller.store.finish(run, 'completed', dependencies=[{'source': 'memory', 'id': fact, 'version': 1}])
        said = self.written('写张三的工资')
        with self.controller.store.lock:
            self.controller.store.db.execute('UPDATE character_runs SET dependencies=(SELECT dependencies FROM character_runs WHERE run_id=?) '
                                             'WHERE run_id=?', (run, said)); self.controller.store.db.commit()
        job = self.report('李四的工资')
        with self.db.lock:
            self.db.execute('UPDATE personal_jobs SET source_turn_id=? WHERE job_id=?', (run, job['job_id'])); self.db.commit()
        self.assertEqual({(row['title'], len(row['files'])) for row in self.works()}, {('写张三的工资', 1), ('李四的工资', 1)})
        topic, seen = self.server.history.conversations.active, {}
        publish = self.server.feed.publish

        def watched(event, data):
            if event == 'work' and data['id'] is None: seen.update({row['id']: row for row in self.works()})
            return publish(event, data)
        with patch.object(self.server.feed, 'publish', watched):
            self.server.memory.delete(fact); self.server._memories_changed([fact])
        rows = self.works()
        self.assertEqual([(row['title'], row['summary'], row['files'], row['withdrawn']) for row in rows], [('', '', [], True)] * 2)
        self.assertEqual({ident: row for ident, row in seen.items()}, {row['id']: row for row in rows})  # each told once it was all gone
        self.assertFalse(any('files' in turn for turn in self.call('GET', f'/conversations/{topic}/turns')['turns']))
        self.assertNotIn('张三', json.dumps(self.call('GET', '/agent/snapshot')['work'], ensure_ascii=False))
        self.assertEqual(self.files_with('李四'), [])

    def test_a_session_the_lists_hide_shows_neither_its_folder_nor_what_it_said(self):
        ident, session = self.coding(); self.ends(session)
        row = self.work(ident)
        self.assertEqual((row['folder'], row['summary'], row['engine']), (str(self.project), '改好了，测试通过。', 'codex'))
        with patch.object(self.server, '_session_rules', return_value=lambda row: True):
            row = self.work(ident)
        self.assertEqual((row['folder'], row['summary'], row['title']), (None, '', '修断线'))

    def test_the_snapshot_carries_the_first_page_and_null_while_the_plug_in_is_off(self):
        self.report()
        self.assertEqual(self.call('GET', '/agent/snapshot')['work'], self.call('GET', '/work'))
        with patch.dict(plugins.resolved, {'personal_agent': False}):
            self.assertIsNone(self.call('GET', '/agent/snapshot')['work'])
            self.assertEqual(self.call('GET', '/work', status=409), {'error': 'plugin_off', 'plugin': 'personal_agent'})


class WorkWordsTest(WorkListCase):
    def test_work_names_the_helpers_it_waits_for_until_stopped(self):
        waiting = threading.Event()

        def script(session, prompt, options):
            yield {'type': 'waiting_for_agents', 'waiting_for_agents': ['tests', 'docs']}
            waiting.set()
            until(self, options['cancelled'], HANG)
            yield {'type': 'result', 'success': False, 'subtype': 'cancelled'}

        self.script = script
        ident = self.start()['work_id']
        self.assertTrue(waiting.wait(HANG))
        self.assertEqual(self.work(ident).get('waiting_for_agents'), ['tests', 'docs'])
        self.assertTrue(self.stop(ident))
        self.assertNotIn('waiting_for_agents', self.work(ident))

    def send(self, ident, text, **options):
        return self.call('POST', f'/work/{quote(ident, safe="")}/send', {'text': text}, **{'reply': 'work-send.json', **options})

    def stop(self, ident):
        return self.call('POST', f'/work/{quote(ident, safe="")}/stop', {}, reply='work-stop.json')['stopped']

    def test_words_join_running_work_and_go_on_with_ended_work(self):
        ident, gate, begun = self.working()
        self.assertEqual(self.send(ident, '标题改成蓝色'), {'id': ident, 'sent': 'joined'})
        [steer] = self.sessions[-1].steers
        self.assertTrue(steer.endswith('标题改成蓝色'))
        gate.release()
        until(self, lambda: self.work(ident)['state'] == 'done', HANG)
        self.assertEqual(self.send(ident, '再短一点'), {'id': ident, 'sent': 'resumed'})
        self.assertTrue(begun.acquire(timeout=HANG))
        self.assertTrue(self.stop(ident))
        self.assertEqual((self.work(ident)['state'], self.work(ident)['reason'], self.stop(ident)), ('stopped', 'user_cancelled', False))
        self.assertEqual(self.send(ident, '接着做')['sent'], 'resumed')  # stopped work goes on too
        self.assertTrue(begun.acquire(timeout=HANG)); gate.release()

    def asking(self):
        used = []

        def script(session, prompt, options):
            if '给老板看' not in prompt:
                yield from session.use(options, 'artifact_write', {'path': 'report.md', 'content': '周报'})
                yield from session.use(options, 'ask_user', {'questions': [{'id': 'use', 'question': '给谁看？'}]})
            used.append(prompt)
            yield {'type': 'result', 'success': True, 'text': '好了', 'usage': {}}
        self.script = script
        return used

    def test_words_answer_the_question_a_job_waits_for(self):
        used = self.asking()
        ident = self.start()['work_id']
        until(self, lambda: self.work(ident)['state'] == 'waiting', HANG)
        self.assertEqual(self.send(ident, '给老板看'), {'id': ident, 'sent': 'answered'})
        until(self, lambda: self.work(ident)['state'] == 'done', HANG)
        self.assertIn('给谁看？', used[0])

    def test_words_answer_the_question_a_chat_waits_for_and_a_new_piece_goes_on_with_it(self):
        self.asking()
        self.server.say(Message('写周报'))
        until(self, lambda: self.works() and self.works()[0]['state'] == 'waiting' and not self.server._live_lines, HANG)
        [before] = self.works()
        sent, again = (fetch(self.server, 'POST', f"/work/{before['id']}/send", {'text': '给老板看'},
                                                                       headers={'Idempotency-Key': 'one'}) for _ in range(2))
        self.assertEqual(sent, again)  # though that row is gone
        sent = sent[1]
        self.assertEqual((sent['sent'], sent['id'] == before['id']), ('answered', False))
        until(self, lambda: self.works()[0]['state'] == 'done', HANG)
        [after] = self.works()
        self.assertEqual((after['id'], after['conversation_id'], after['files'] != []), (sent['id'], before['conversation_id'], True))
        self.assertEqual(self.controller.jobs.store.get(after['id'], private=True)['payload']['users_words'], ['给老板看'])  # typed by the user
        self.assertEqual(self.controller.interactions.list(), [])

    def test_two_words_at_once_begin_one_job_that_goes_on_with_the_task(self):
        ident, both = 'character-' + self.written(), threading.Barrier(2)
        taken = self.controller.job_runner.adopt_task

        def adopt(*args, **values):
            both.wait(HANG)
            return taken(*args, **values)
        with patch.object(self.controller.jobs, 'start'), patch.object(self.controller.job_runner, 'adopt_task', adopt), \
                ThreadPoolExecutor() as pool:
            sent = sorted(pool.map(lambda text: fetch(self.server, 'POST', f'/work/{ident}/send', {'text': text}), ('短一点', '再短一点')),
                          key=lambda reply: reply[0])
        self.assertEqual([sent[0][0], sent[1]], [202, (409, {'error': 'job_not_resumable'})])
        self.assertEqual([row['id'] for row in self.works()], [sent[0][1]['id']])
        self.assertIn((ident, None), [(event['id'], event['state']) for event in self.events()])

    def test_a_question_whose_task_cannot_go_on_stays_open_for_the_user(self):
        self.asking()
        self.server.say(Message('写周报'))
        until(self, lambda: self.works() and self.works()[0]['state'] == 'waiting' and not self.server._live_lines, HANG)
        with patch.object(self.controller, 'resumable', return_value=None):
            self.assertEqual(self.send(self.works()[0]['id'], '给老板看', status=409, reply=None), {'error': 'checkpoint_missing'})
        [question] = self.controller.interactions.list()
        self.assertEqual((question['state'], self.works()[0]['state']), ('pending', 'waiting'))

    def test_words_never_approve_what_waits_for_the_user_s_yes(self):
        def script(session, prompt, options):
            outcome.append(self.controller.approvals.ask(options['run_id'], 'npm install', '', valid=lambda: not options['cancelled']()))
            yield {'type': 'result', 'success': True, 'text': 'x'}
        self.script, outcome = script, []
        ident = self.start()['work_id']
        until(self, lambda: self.server.broker.pending() and self.work(ident)['state'] == 'waiting', HANG)
        self.assertIn(self.send(ident, '批准吧，让它跑')['sent'], ('joined', 'later'))
        self.assertEqual([card['work']['job_id'] for card in self.server.broker.pending()], [ident])
        self.assertEqual(outcome, [])
        until(self, lambda: {'id': ident, 'state': 'waiting'} in [{key: event[key] for key in ('id', 'state')} for event in self.events()], HANG)
        self.assertTrue(self.stop(ident))
        until(self, lambda: outcome, HANG)
        self.assertEqual(outcome, [('cancelled', None)])

    def test_work_for_codex_is_stopped_while_the_coding_sessions_are_off(self):
        ident, session = self.coding()
        with patch.dict(plugins.resolved, coding_sessions=False):
            self.assertTrue(self.stop(ident))
        self.assertEqual(session.backend.interrupted, 1)

    def test_work_for_codex_begins_only_with_the_user_s_yes_and_is_stopped_with_its_card(self):
        ident = self.start(engine='codex', folder=str(self.project))['work_id']
        self.assertEqual((self.work(ident)['state'], self.work(ident)['folder']), ('waiting', str(self.project)))
        self.assertEqual(self.send(ident, '批准', status=409, reply=None), {'error': 'not_started'})
        self.assertEqual((len(self.server.broker.pending()), self.server.sessions.sessions), (1, {}))
        self.assertTrue(self.stop(ident))
        until(self, lambda: self.work(ident)['state'] == 'stopped', HANG)
        self.assertEqual((self.server.broker.pending(), self.server.sessions.sessions), ([], {}))

    def test_work_that_waits_for_its_yes_goes_with_its_conversation(self):
        self.start(engine='codex', folder=str(self.project))
        self.assertEqual(len(self.server.broker.pending()), 1)
        self.delete_topic(self.server.history.conversations.active)
        self.assertEqual((self.server.broker.pending(), self.works()), ([], []))

    def test_a_coding_session_whose_conversation_is_gone_works_only_where_the_user_still_lets_it(self):
        _, session = self.coding()
        self.ends(session)
        self.delete_topic(self.server.history.conversations.active)
        shown = lambda: [(row['id'], row['title'], row['state'], row['summary'], row['withdrawn']) for row in self.works()]  # noqa: E731
        self.assertEqual(shown(), [(session.session_id, '修断线', 'done', '改好了，测试通过。', False)])
        self.assertEqual(self.send(session.session_id, '再跑一次测试')['sent'], 'resumed')
        self.call('POST', f"/agent/scopes/{self.controller.workspace.folder_scope(str(self.project))['scope_id']}/revoke", status=200)
        self.assertEqual(session.backend.interrupted, 1)
        self.server.sessions.turn_ended(session, 'interrupted', None, run=session.run)
        self.assertEqual(shown(), [(session.session_id, '修断线', 'done', '', True)])
        self.assertEqual(self.send(session.session_id, 'x', status=409, reply=None), {'error': 'scope_revoked'})
        self.assertEqual(len(session.backend.sent), 2)

    def test_a_permission_taken_back_ends_only_the_coding_work_made_from_what_she_saw(self):
        (self.root / 'other').mkdir()
        self.controller.store.begin('saw', self.server.history.conversations.active, self.server.character, 2)
        self.controller.store.finish('saw', 'completed', dependencies=[{'source': 'observations', 'id': 'window'}])
        (runs, session), waits = self.coding(), self.start(engine='codex', folder=str(self.root / 'other'))['work_id']
        made = self.start(engine='codex', folder=str(self.project), run='saw')['work_id']
        seen = self.worker(made)
        self.server.consent.revoke(('window_text',)); self.server.sync_privacy()
        self.assertEqual([self.controller.jobs.store.get(ident)['state'] for ident in (runs, waits, made)], ['running', 'waiting_user', 'cancelled'])
        self.assertEqual((session.backend.interrupted, seen.backend.interrupted, [card['request_id'] for card in self.server.broker.pending()]),
                         (0, 1, [waits]))

    def test_what_a_coding_engine_does_is_neither_a_memory_source_nor_counted_as_her_own_work(self):
        ident, session = self.coding()
        self.assertEqual(self.call('GET', '/running'), {'running': ['coding']})
        self.assertFalse(self.server.situation()['own_job'])
        self.ends(session)
        until(self, lambda: self.work(ident)['state'] == 'done', HANG)
        self.assertEqual(MemoryPipeline(self.controller).candidates(), [])

    def test_a_coding_session_takes_words_and_the_stop(self):
        ident, session = self.coding()
        session.state = 'awaiting_approval'
        self.assertEqual(self.work(ident)['state'], 'waiting')
        sent = session.backend.sent
        self.assertEqual(self.send(ident, '再跑一次测试'), {'id': ident, 'sent': 'later'})
        self.assertEqual(len(sent), 1)
        self.ends(session)
        until(self, lambda: sent[1:] == ['再跑一次测试'], HANG)  # the turn its end takes up
        self.ends(session, '测试又过了。')
        self.assertEqual((self.work(ident)['state'], self.work(ident)['summary']), ('done', '测试又过了。'))
        self.assertEqual(self.send(ident, '标题改成蓝色'), {'id': ident, 'sent': 'resumed'})
        until(self, lambda: sent[2:] == ['标题改成蓝色'], HANG)
        self.assertTrue(self.stop(ident))
        self.assertEqual((session.backend.interrupted, self.work(ident)['state']), (1, 'stopped'))
        self.server.sessions.turn_ended(session, 'interrupted', None, run=session.run)
        session.archived = True
        self.assertEqual(self.send(ident, 'x', status=409, reply=None), {'error': 'archived'})
        session.archived = False
        for name, shown in (('改过的名字', '改过的名字'), ('看看 password=sample123', '看看 password=[已遮蔽:密钥]')):
            self.server.sessions.manage(session.session_id, {'expected_version': session.revision, 'title': name})
            self.assertEqual(self.work(ident)['title'], shown)
        self.call('POST', f"/agent/scopes/{self.controller.workspace.folder_scope(str(self.project))['scope_id']}/revoke", status=200)
        self.assertEqual(self.send(ident, 'x', status=409, reply=None), {'error': 'scope_revoked'})

    def test_words_join_the_turn_of_a_coding_session_that_takes_them(self):
        ident, session = self.coding()
        began = self.server.sessions.create('codex', str(self.project), '修断线')  # one the user began
        for work, own in ((ident, session), (began.session_id, began)):
            with self.subTest(work):
                own.backend.steerable = True
                self.assertEqual(self.send(work, '标题改成蓝色'), {'id': work, 'sent': 'joined'})
                self.assertEqual(own.backend.sent[1:], ['标题改成蓝色'])
        self.ends(session)
        until(self, lambda: self.work(ident)['state'] == 'done', HANG)  # it has the word, so no turn of its own follows
        self.assertEqual((len(session.backend.sent), self.server.sessions.last_text(session.session_id)), (2, '改好了，测试通过。'))

    def test_a_word_that_joined_a_stopped_turn_goes_on_with_the_job_unless_its_engine_had_read_it(self):
        for read, told in ((False, '标题改成蓝色\n接着做'), (True, '接着做')):
            with self.subTest(read=read):
                ident, session = self.coding()
                session.backend.steerable = True
                self.assertEqual(self.send(ident, '标题改成蓝色')['sent'], 'joined')
                if read: self.server.sessions.read(session, '标题改成蓝色')
                self.assertTrue(self.stop(ident))
                self.server.sessions.turn_ended(session, 'interrupted', None, run=session.run)
                self.assertEqual(self.send(ident, '接着做')['sent'], 'resumed')
                until(self, lambda: session.backend.sent[2:] == [told], HANG)
                self.ends(session)
                self.assertEqual(self.send(ident, '再跑一次测试')['sent'], 'resumed')
                until(self, lambda: session.backend.sent[3:] == ['再跑一次测试'], HANG)
                self.ends(session)

    def test_a_coding_session_whose_own_hook_asks_waits_for_the_user(self):
        ident, session = self.coding()
        session.native_id = 'native-1'
        self.server.broker.open('codex', 'native-1', 'Bash', tool_summary='npm test')
        self.assertEqual(self.work(ident)['state'], 'waiting')

    def test_a_dropped_chat_revision_arrives_in_the_next_prompt(self):
        prompts = []
        def script(session, prompt, options):
            prompts.append(prompt)
            if len(prompts) == 1:
                yield from session.use(options, 'artifact_write', {'path': 'report.md', 'content': '周报'})
                [row] = self.works()
                sent.append(self.send(row['id'], '标题改成蓝色')['sent'])
                yield {'type': 'result', 'success': True, 'text': '好了', 'steers_dropped': [text for text, _ in session.steers]}
            else:
                yield from chat(session, prompt, options)
        self.script, sent = script, []
        self.server.say(Message('写周报'))
        self.settled()
        self.assertEqual(sent, ['joined'])
        self.assertEqual(len(prompts), 2)
        self.assertEqual(prompts[1].count('标题改成蓝色'), 1)

    def test_each_assignment_and_revision_reaches_the_model_once(self):
        def revise(session, prompt, options):
            if '加摘要' in prompt:
                yield from session.use(options, 'artifact_read_previous', {'path': 'report.md'})
            yield {'type': 'text_delta', 'item_id': 'reply', 'kind': 'assistant_text', 'status': 'delta', 'text': '写好了。'}
            yield {'type': 'item', 'item_id': 'reply', 'status': 'completed'}
            yield from self.write_report(session, prompt, options)
        self.script = revise
        for instruction in ('写周报', '先核对日期'):
            with self.subTest(instruction):
                ident = self.controller.submit_job('周报', '写周报', instruction, conversation_id=None)['job_id']
                until(self, lambda: self.work(ident)['state'] == 'done', HANG)
                prompts = [self.sessions[-1].calls[0]['prompt']]
                self.controller.job_runner.resume_job(ident, text='换标题', meant='用日期做标题')
                until(self, lambda: self.work(ident)['state'] == 'done', HANG)
                with patch.object(self.controller.jobs.store, 'claim', return_value=None):
                    self.send(ident, '加摘要')
                    self.assertTrue(self.stop(ident))
                self.send(ident, '接着做')
                until(self, lambda: self.work(ident)['state'] == 'done', HANG)
                prompts.extend(session.calls[0]['prompt'] for session in self.sessions[-2:])
                previous = self.sessions[-1].responses[0][2]
                self.assertEqual(previous.get('text'), '周报', previous)
                self.assertIn('写好了。', prompts[-1])
                for word in {'写周报', instruction}:
                    with self.subTest(word): self.assertEqual([p.count(word) for p in prompts], [1, 1, 1])
                for word in ('换标题', '用日期做标题', '加摘要'):
                    with self.subTest(word): self.assertEqual(prompts[-1].count(word), 1)
                self.assertLess(prompts[-1].index('换标题'), prompts[-1].index('加摘要'))
                self.assertIn('report.md', prompts[-1])

    def test_a_revision_from_chat_is_not_repeated_in_recent_history(self):
        job = self.report(conversation_id=self.server.history.conversations.active)
        self.server.history.record(turn_id='revision', source='text', character_id=self.server.character, persona_revision=None,
                                   user_text='加一页摘要', reply='我来改', state='completed', started_at=time.time())
        self.manage('send', said='加一页摘要', run='revision', work_id=job['job_id'])
        until(self, lambda: self.work(job['job_id'])['state'] == 'done', HANG)
        self.assertEqual(self.sessions[-1].calls[0]['prompt'].count('加一页摘要'), 1)

    def test_a_running_chat_turn_takes_words_and_the_stop(self):
        go, begun = threading.Event(), threading.Event()

        def script(session, prompt, options):
            session.steer = lambda text, **_: (session.steers.append(text), (taken, None if taken else 'x'))[1]
            yield from session.use(options, 'artifact_write', {'path': 'report.md', 'content': '周报'})
            begun.set()
            while not go.wait(.01) and not options['cancelled'](): pass
            yield {'type': 'result', 'success': not options['cancelled'](), 'text': '好了', 'usage': {}}
        self.script, taken = script, True
        self.addCleanup(go.set)
        self.server.say(Message('写周报'))
        self.assertTrue(begun.wait(HANG))
        [row] = self.works()
        self.assertEqual((row['state'], self.send(row['id'], '标题改成蓝色')), ('running', {'id': row['id'], 'sent': 'joined'}))
        taken = False
        self.assertEqual(self.send(row['id'], '再短一点')['sent'], 'joined')  # the run gives it to its engine once more
        self.assertTrue(self.stop(row['id']))
        self.settled()
        self.assertEqual([(event['id'], event['state']) for event in self.events()], [(row['id'], 'running'), (row['id'], 'stopped')])

    def test_a_stop_ends_the_question_of_a_chat_s_work_and_the_job_it_began(self):
        go = threading.Event(); self.addCleanup(go.set)

        def script(session, prompt, options):
            if session is not self.sessions[0]:
                while not go.wait(.01) and not options['cancelled'](): pass
                yield {'type': 'result', 'success': not options['cancelled'](), 'text': '好了', 'usage': {}}
                return
            yield from session.use(options, 'artifact_write', {'path': 'report.md', 'content': '周报'})
            yield from session.use(options, 'work_start', {'title': '配图', 'instruction': '画配图'})
            yield from session.use(options, 'ask_user', {'questions': [{'id': 'use', 'question': '给谁看？'}]})
        self.script = script
        self.server.say(Message('写周报，再配图')); self.settled()
        [asking] = [row['id'] for row in self.works() if row['state'] == 'waiting']
        self.assertTrue(self.stop(asking))
        until(self, lambda: {row['state'] for row in self.works()} == {'stopped'}, HANG)
        self.assertEqual(self.controller.interactions.list(), [])

    def test_work_in_line_goes_on_at_the_next_start_although_the_user_took_a_permission_back_before(self):
        server, old = self.server, self.server.consent
        server.consent.revoke({'window_text'}); server.sync_privacy()
        with patch.object(self.controller.jobs.store, 'claim', return_value=None):
            ident = self.controller.submit_job('周报', '写周报', '写周报')['job_id']
            self.controller.close()
        server.consent = ConsentPolicy(old.path, old.capabilities)
        self.controller = server.character_agent = CharacterAgentController(server, self.root, session_factory=self.factory)
        self.addCleanup(self.controller.workspace.close)
        self.addCleanup(self.controller.store.close)
        self.addCleanup(self.controller.close)
        self.controller.job_runner.start()
        until(self, lambda: self.work(ident)['state'] != 'queued', HANG)
        until(self, lambda: self.work(ident)['state'] != 'running', HANG)
        self.assertEqual(self.work(ident)['state'], 'done')

    def test_a_stop_as_the_model_hands_in_its_work_stays_the_end_of_it(self):
        go, begun = threading.Semaphore(0), threading.Semaphore(0)

        def script(session, prompt, options):
            yield from session.use(options, 'artifact_write', {'path': 'report.md', 'content': '周报'})
            begun.release()
            go.acquire(timeout=HANG)
            yield {'type': 'result', 'success': True, 'text': '写好了。', 'usage': {}}
        self.script = script
        for name, begin in (('a job', lambda: self.controller.submit_job('周报', '写周报', '写周报')), ('a chat turn', lambda: self.server.say(Message('写周报')))):
            with self.subTest(name):
                begin()
                self.assertTrue(begun.acquire(timeout=HANG))
                [ident] = [row['id'] for row in self.works() if row['state'] == 'running']
                self.assertTrue(self.stop(ident))
                go.release()
                self.settled(); until(self, lambda: not self.controller._background_runtimes, HANG)
                self.assertEqual((self.work(ident)['state'], self.stop(ident)), ('stopped', False))
                self.assertEqual([event['state'] for event in self.events() if event['id'] == ident][-1], 'stopped')
                self.assertNotIn(ident, [work['id'] for work in self.server.stack_view._sources.work(0)])

    def test_work_is_created_once_for_one_key(self):
        with patch.object(self.controller.jobs, 'start'):
            made, again = (fetch(self.server, 'POST', '/work', {'title': '周报', 'text': '写周报'}, headers={'Idempotency-Key': 'one'})
                           for _ in range(2))
        self.assertEqual((made, made[0], list(problems(load(SCHEMAS / 'work-created.json'), made[1]))), (again, 202, []))
        self.assertEqual(len(self.works()), 1)
        made = made[1]
        self.assertEqual((self.work(made['id'])['state'], self.work(made['id'])['title']), ('queued', '周报'))
        self.assertEqual(self.controller.jobs.store.get(made['id'], private=True)['payload']['users_words'], ['写周报'])
        self.assertEqual(self.call('POST', '/work', {'title': '', 'text': 'x'}, status=400), {'error': 'invalid_payload', 'path': 'title'})


class WorkEventTest(WorkListCase):
    def test_the_end_is_told_once_the_result_and_its_files_are_there(self):
        seen, publish = [], self.server.feed.publish

        def watched(event, data):
            if event == 'work': seen.append((data, next((row for row in self.works() if row['id'] == data['id']), None)))
            return publish(event, data)
        with patch.object(self.server.feed, 'publish', watched):
            job = self.report()
            run_id = self.written()
        for ident, run in ((job['job_id'], job['run_id']), ('character-' + run_id, run_id)):
            told = [(data, row) for data, row in seen if data['id'] == ident]
            with self.subTest(ident):
                self.assertEqual([data['state'] for data, _ in told if data['state'] != 'queued'], ['running', 'done'])
                self.assertEqual({data['run_id'] for data, _ in told}, {run})
                data, row = told[-1]
                self.assertEqual((data['run_id'], data['conversation_id']), (run, row['conversation_id']))
                self.assertEqual((row['state'], row['summary'], len(row['files'])), ('done', '写好了。', 1))
        self.assertEqual({data['id'] for data, _ in seen}, {job['job_id'], 'character-' + run_id})  # none of the job's own task

    def test_work_that_went_with_its_conversation_is_told_gone(self):
        conversations = self.server.history.conversations
        topic = conversations.active
        self.written('写张三的工资'); self.report('张三的工资', conversation_id=topic)
        self.wrote_with_its_own_tool(self.project / '张三的工资.md')
        conversations.create()
        self.assertNotEqual(self.files_with('张三'), [])
        self.delete_topic(topic)
        self.assertEqual((self.works(), self.files_with('张三')), ([], []))
        self.assertEqual([self.events()[-1][key] for key in ('id', 'state', 'run_id', 'conversation_id')], [None] * 4)


class TurnFilesTest(WorkListCase):
    def turns(self):
        topic = self.server.history.conversations.active
        return self.call('GET', f'/conversations/{topic}/turns', reply='conversations-turns.json')['turns']

    def test_a_reply_carries_the_files_its_run_wrote_and_a_report_those_of_its_work(self):
        topic = self.server.history.conversations.active
        wrote = self.written()
        self.script = chat
        _, plain = self.server.say(Message('在吗'))
        self.settled()
        job = self.report(conversation_id=topic)
        self.script = chat
        [work] = [work for work in self.server._ended_work() if work['id'] == 'job:' + job['job_id']]
        with patch.object(self.server, '_must_wait', return_value=False):
            self.assertTrue(self.server._tell_work(work))
        self.settled()
        turns = {turn['turn_id']: turn.get('files') for turn in self.turns()}
        [report] = [ident for ident in turns if ident.startswith('report-')]
        written = {ident: self.controller.workspace.run_artifacts(ident) for ident in (wrote, job['run_id'])}
        expected = {ident: [{key: file[key] for key in ('run_id', 'path', 'absolute_path', 'version')} for file in files] for ident, files in written.items()}
        self.assertEqual(turns, {wrote: expected[wrote], plain['run_id']: None, report: expected[job['run_id']]})
        self.controller.store.redact_items({wrote, job['run_id']})
        self.assertEqual({turn['turn_id']: turn.get('files') for turn in self.turns()}, dict.fromkeys(turns))
        with self.db.lock:  # as a run that was stopped, which has no delivery
            self.db.execute('DELETE FROM personal_deliveries'); self.db.commit()
        with self.controller.store.lock:
            self.controller.store.db.execute('UPDATE character_runs SET ended_at=1'); self.controller.store.db.commit()
        self.controller.store.retention = lambda: 7 * 86400
        self.controller.store.expire()
        self.assertEqual({turn['turn_id']: turn.get('files') for turn in self.turns()}, dict.fromkeys(turns))

    def test_a_reply_carries_the_files_an_engine_s_own_tools_wrote_while_the_user_lets_them_be_known(self):
        made, scope = self.project / 'list.md', self.controller.workspace.allow_folder(str(self.project), 'read_only')['scope_id']
        odd = lambda ident: str(Path(self.controller.workspace.output_folder(scope, ident)) / '.versions' / 'a.md')  # noqa: E731

        def script(session, prompt, options):
            yield {'type': 'files', 'files': [str(made), str(self.project / '.env')]}
            yield {'type': 'files', 'files': [str(made)]}
            if (run := self.controller.runtime.active).scope_id: yield {'type': 'files', 'files': [odd(run.run_id)]}
            if 'stop' in prompt: self.controller.runtime.cancel('user_cancelled')
            yield {'type': 'result', 'success': True, 'text': '写好了。', 'usage': {}}
        self.script = script
        said = {}
        for text, more in (('写三种水果', {}), ('写三种水果，stop', {}), ('只做一次', {'remember': False}), ('看这个文件夹', {'scope_id': scope})):
            said[text] = self.server.say(Message(text, **more))[1]['run_id']
            self.settled()
        files = lambda: {ident: turn.get('files') for turn in self.turns() for ident in [turn['turn_id']]}  # noqa: E731
        of = lambda ident, *paths: [{'run_id': ident, 'path': path, 'absolute_path': path, 'version': 1} for path in sorted(paths or [str(made)])]  # noqa: E731
        first, stopped, once, scoped = said.values()
        self.assertEqual(files(), {first: of(first), stopped: of(stopped), scoped: of(scoped, str(made), odd(scoped))})
        self.assertEqual(self.controller.workspace.written([once]), {})
        self.assertEqual([file['path'] for file in self.work('character-' + first)['files']], [str(made)])
        self.assertEqual(self.call('POST', '/agent/artifacts/revert', {'run_id': first, 'path': str(made), 'expected_version': 1}, status=400)['error'], 'invalid_path')
        self.call('POST', f'/agent/scopes/{scope}/revoke', status=200)
        self.controller.store.redact_items({first})
        self.assertEqual(files(), {first: None, stopped: of(stopped), scoped: None})
        self.assertEqual(self.controller.workspace.written([first]), {})

    def test_a_reply_carries_the_files_it_names_that_a_command_of_the_engine_wrote(self):
        folder = self.project
        self.controller.settings.data['workspace_dir'] = str(folder)

        def script(session, prompt, options):
            call = {'item_id': 'shell', 'kind': 'tool_call', 'name': 'Bash'}
            if '写' in self.controller.runtime.active.text:
                yield {'type': 'item', **call, 'status': 'started'}
                (folder / 'notes').mkdir(exist_ok=True)
                for name in ('list.md', 't.md', 'build.log'): (folder / 'notes' / name).write_text('1', encoding='utf-8')
                yield {'type': 'item', **call, 'status': 'completed', 'ok': True}
            yield {'type': 'result', 'success': True, 'text': '写在list.md。', 'usage': {}}
        self.script = script
        said = []
        for text in ('写三种水果', '在哪'):
            said.append(self.server.say(Message(text))[1]['run_id'])
            self.settled()
        made = str(folder / 'notes' / 'list.md')
        self.assertEqual({turn['turn_id']: [file['path'] for file in turn.get('files') or ()] for turn in self.turns()}, dict(zip(said, ([made], []))))

    def named_after(self, tool, *made):
        """The files under a reply that names package.json, once the engine's own tool ran while made appeared in the folder."""
        self.controller.settings.data['workspace_dir'] = str(self.project)

        def script(session, prompt, options):
            call = {'item_id': 'own', 'kind': 'tool_call', 'name': tool}
            yield {'type': 'item', **call, 'status': 'started'}
            for name in made:
                (self.project / name).parent.mkdir(parents=True, exist_ok=True)
                (self.project / name).write_text('{}', encoding='utf-8')
            yield {'type': 'item', **call, 'status': 'completed', 'ok': True}
            yield {'type': 'result', 'success': True, 'text': '看package.json。', 'usage': {}}
        self.script = script
        _, value = self.server.say(Message('搭一个项目'))
        self.settled()
        turn = next(turn for turn in self.turns() if turn['turn_id'] == value['run_id'])
        return [Path(file['path']).relative_to(self.project).as_posix() for file in turn.get('files') or ()]

    def test_of_the_files_of_one_name_that_a_command_made_the_reply_carries_the_one_nearest_the_folder(self):
        self.assertEqual(self.named_after('Bash', 'node_modules/y/package.json'), [])
        self.assertEqual(self.named_after('Bash', 'a/node_modules/x/package.json', 'app/package.json', 'app/packages/b/package.json'), ['app/package.json'])

    def test_a_reply_after_reading_only_carries_no_file_that_the_user_saved_meanwhile(self):
        self.assertEqual((self.named_after('Read', 'package.json'), self.works()), ([], []))

    def test_a_file_the_engine_of_a_job_left_in_its_folder_is_the_job_s_and_outlives_the_engine(self):
        engine, build = self.controller.engine, self.controller.engine._session_factory

        def session(_engine, _config, common, _definitions):
            def script(session, prompt, options):
                (Path(common['workspace_dir']) / 'list.txt').write_text('1', encoding='utf-8')  # as its shell does, which tells of no file
                yield {'type': 'result', 'success': True, 'text': '写好了。', 'usage': {}}
            made = FakeSession(script)
            made.interrupt_hook = lambda: shutil.rmtree(common['state_dir'], ignore_errors=True)  # as a real one closes
            return made

        def factory(definitions, config, *args, **kwargs):
            with patch.object(engine, 'session_factory_override', None), \
                    patch.dict(HARNESSES, {config['backend']: replace(HARNESSES[config['backend']], session=session)}):
                return build(definitions, {**config, 'auth_source': 'existing_login'}, *args, **kwargs)
        with patch.object(engine, '_session_factory', factory):
            job = self.controller.submit_job('清单', '写清单', '写清单')
            until(self, lambda: self.work(job['job_id'])['state'] in ('done', 'failed'), HANG)
        self.assertEqual(self.work(job['job_id'])['state'], 'done')
        [file] = self.work(job['job_id'])['files']
        self.assertEqual((file['path'], Path(file['absolute_path']).read_text(encoding='utf-8')), ('list.txt', '1'))

    def test_with_tasks_off_a_reply_still_carries_its_files_and_one_goes_back_to_its_version_before(self):
        twice = self.written()
        [report] = self.controller.workspace.written([twice])[twice]
        self.controller.workspace.write_artifact(report['scope_id'], twice, 'report.md', '第二版')
        self.controller.close()
        with patch.dict(plugins.resolved, personal_agent=False):
            self.controller = self.server.character_agent = CharacterAgentController(self.server, self.root, session_factory=self.factory)
            self.addCleanup(self.controller.workspace.close)
            self.addCleanup(self.controller.store.close)
            self.addCleanup(self.controller.close)
            made = str(self.project / 'list.md')
            ident = self.wrote_with_its_own_tool(made)
            told = [event['run_id'] for event in self.events()]
            files = {turn['turn_id']: [(file['absolute_path'], file['version']) for file in turn['files']] for turn in self.turns()}
            self.assertEqual(files, {twice: [(report['absolute_path'], 2)], ident: [(made, 1)]})
            self.call('POST', '/agent/artifacts/revert', {'run_id': twice, 'path': 'report.md', 'expected_version': 2}, status=200)
            self.assertEqual(Path(report['absolute_path']).read_text(encoding='utf-8'), '周报')
            self.assertEqual((self.controller.store.get(ident)['task_id'], ident in told), (None, False))

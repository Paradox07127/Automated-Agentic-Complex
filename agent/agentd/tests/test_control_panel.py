"""Product HTTP + persistence regressions for the native agent control panel."""
import json
import sqlite3
import sys
import tempfile
import threading
import time
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from daemon.error_record import failure
from daemon.line import Line
from personal.history import History
from personal.memory import Memory
from sessions.own import OwnSession, SessionManager
from infra.store import open_store
from character_agent.services.store import RunStore
import support
from support import give_stores, old_delivery, old_task
import test_server


class ControlPanelTest(test_server.FeedServerCase):
    request = support.request

    def setUp(self):
        super().setUp()
        self.addCleanup(self.tmp.cleanup)
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'agentd.sqlite'
        give_stores(self, self.server, self.tmp.name)
        self.history = self.server.history
        self.manager = SessionManager(self.server.broker, self.server.announce, Path(self.tmp.name), '', 'hook', store=open_store(self.path))
        self.server.sessions = self.manager
        self.addCleanup(self.manager.store.close)
        self.addCleanup(self.manager.close)

    def record(self, text='original', reply='answer'):
        return self.history.record(turn_id='turn-' + text, source='text', character_id=self.server.character, persona_revision='1',
                                   user_text=text, reply=reply, state='completed', started_at=1)

    def conversations(self):
        code, body = self.request('GET', '/conversations')
        self.assertEqual(code, 200)
        return body['conversations']

    def test_restart_keeps_the_active_conversation_and_independent_windows(self):
        self.record()
        first = self.conversations()[0]
        self.assertEqual(len(self.history.window(self.server.character, 10, {})), 1)
        code, second = self.request('POST', '/conversations', {})
        self.assertEqual(code, 201)
        self.assertEqual(self.history.window(self.server.character, 10, {}), [])
        self.record('second')
        rows = self.request('GET', '/conversations/' + second['id'] + '/turns')[1]['turns']
        self.assertEqual([r['user_text'] for r in rows], ['second'])
        self.assertEqual(self.request('POST', '/conversations/' + first['id'] + '/activate', {'expected_version': first['revision']})[0], 200)
        self.assertEqual(self.history.window(self.server.character, 10, {})[0][1][0]['content'], 'original')
        restarted = History(open_store(self.path), character_id=self.server.character)
        self.addCleanup(restarted.db.close)
        self.assertEqual(restarted.conversations.active, first['id'])
        self.assertEqual(len(restarted.conversations.list()), 2)

    def test_a_turn_names_the_facts_first_taken_from_it(self):
        self.addCleanup(setattr, self.server, 'memory', self.server.memory)
        memory = self.server.memory = Memory(open_store(self.path))
        self.addCleanup(memory.db.close)
        for text in ('one', 'two'): self.record(text)

        def take(text, turns, owner=None, by='pipeline'):
            fact = memory.add(text, 'asserted_by_user', by=by, owner=owner)
            with memory.db:
                memory.db.executemany("INSERT INTO fact_sightings VALUES(?,?,'2026-12-16',1)",
                                      [(fact, 'history:turn-' + turn) for turn in turns])
            return fact
        kept = take('likes tea', ('one', 'two'))
        gone = take('likes coffee', ('two',))
        take('of another character', ('two',), owner='someone-else')
        take('the user wrote it in the settings', ('two',), by='user')
        ident = self.conversations()[0]['id']
        learned = lambda: [r.get('learned') for r in self.request('GET', f'/conversations/{ident}/turns')[1]['turns']]
        self.assertEqual(learned(), [[{'id': kept, 'text': 'likes tea'}], [{'id': gone, 'text': 'likes coffee'}]])
        memory.delete(gone)
        self.assertEqual(learned(), [[{'id': kept, 'text': 'likes tea'}], None])

    def test_rename_pin_archive_restore_conflict_and_delete(self):
        self.record()
        first = self.conversations()[0]
        path = '/conversations/' + first['id']
        code, pinned = self.request('PUT', path, {'expected_version': first['revision'], 'title': '自定义标题', 'pinned': True})
        self.assertEqual(code, 200)
        self.assertTrue(pinned['pinned'])
        self.assertEqual(self.request('PUT', path, {'expected_version': first['revision'], 'title': 'stale'})[0], 409)
        code, archived = self.request('PUT', path, {'expected_version': pinned['revision'], 'archived': True})
        self.assertEqual(code, 200)
        self.assertFalse(archived['active'])
        self.assertEqual(self.request('POST', path + '/activate', {'expected_version': archived['revision']})[0], 409)
        self.assertEqual(self.request('POST', path + '/messages', {'text': 'bad'})[0], 409)
        code, restored = self.request('PUT', path, {'expected_version': archived['revision'], 'archived': False})
        self.assertEqual(code, 200)
        self.assertEqual(self.request('DELETE', path, {'expected_version': restored['revision']})[0], 200)
        self.assertEqual(self.history.page()[0], [])
        self.assertEqual(self.history.search('original', self.server.character, 5), [])
        self.assertEqual(self.request('GET', path + '/turns')[0], 404)

    def test_taking_an_archive_back_while_she_speaks_leaves_her_line_and_its_topic(self):
        self.record()
        first = self.conversations()[0]
        path = '/conversations/' + first['id']
        archived = self.request('PUT', path, {'expected_version': first['revision'], 'archived': True})[1]
        opened = self.history.conversations.active
        line = Line(self.server, 'line-own', self.server.turn_generation, 'proactive')
        self.server._live_lines.add(line)
        self.addCleanup(self.server._live_lines.discard, line)
        code, restored = self.request('PUT', path, {'expected_version': archived['revision'], 'archived': False})
        self.assertEqual((code, restored['archived'], restored['active']), (200, False, False))
        self.assertEqual((line.is_set(), self.history.conversations.active), (False, opened))

    def test_a_write_that_waited_for_a_switch_does_nothing_once_the_app_quits(self):
        server, before = self.server, self.conversations()
        [talk] = before
        path, version = '/conversations/' + talk['id'], {'expected_version': talk['revision']}

        class Overtaken:  # the app quits while a request waits for the lock
            def __enter__(self): server.closing = True
            def __exit__(self, *error): pass
        with patch.object(server, '_switch_lock', Overtaken()):
            for call in (('POST', '/conversations', {}), ('PUT', path, {**version, 'title': 'late'}), ('DELETE', path, version),
                         ('POST', path + '/activate', version), ('POST', path + '/cancel', {'run_id': 'r', 'generation': 1})):
                server.closing = False
                self.assertEqual(self.request(*call), (503, {'error': 'unavailable'}), call)
        server.closing = False
        self.assertEqual(self.conversations(), before)

    def test_deleting_a_conversation_erases_its_delivery_index_and_character_tasks(self):
        from character_agent.services.jobs import JobStore
        conversation = self.conversations()[0]
        runs = RunStore(Path(self.tmp.name) / 'task-runs.sqlite')
        self.addCleanup(runs.close)
        memory = Memory(self.history.db)
        jobs = JobStore(memory)
        old_task(self.history.db, 'chat', 'CHAT')
        self.history.db.execute("INSERT INTO task_events(task_id,seq,kind,at) VALUES('chat',1,'succeeded',1)")
        runs.begin('run-chat', conversation['id'], 'aster', 1, delivery_eligible=True)
        runs.finish('run-chat', 'completed', task_id='chat', result={'artifacts': []})
        old_delivery(self.history.db, 'run-chat', 'task:chat', 'CHAT', conversation_id=conversation['id'])
        done = jobs.submit('DONE', {'character_id': 'aster'}, conversation_id=conversation['id'])
        jobs.claim()
        jobs.settle(done['job_id'], 'succeeded', {'task_id': 'chat'}, expected_run_id=done['run_id'])
        kept = jobs.submit('KEPT', {'character_id': 'aster'})
        self.history.conversations.delete(conversation['id'], {'expected_version': conversation['revision']}, runs=runs)
        count = lambda table: self.history.db.execute('SELECT COUNT(*) FROM ' + table).fetchone()[0]
        self.assertEqual((count('personal_deliveries'), count('personal_delivery_events')), (0, 0))
        self.assertEqual([r[0] for r in self.history.db.execute('SELECT run_id FROM personal_job_runs')], [kept['run_id']])
        self.assertEqual((count('tasks'), count('task_events')), (0, 0))

    def test_owned_session_management_persists_and_prevents_resurrection(self):
        session = OwnSession('claude', self.tmp.name, 'original')
        self.manager.sessions[session.session_id] = session
        self.manager.save(session)
        self.manager.add_line(session, 'user', 'secret')
        path = '/sessions/' + session.session_id
        code, item = self.request('PUT', path, {'expected_version': 1, 'pinned': True, 'title': 'renamed'})
        self.assertEqual(code, 200)
        self.assertTrue(item['pinned'])
        self.assertEqual(self.request('DELETE', path, {'expected_version': 1})[0], 409)
        session.busy = True
        self.assertEqual(self.request('PUT', path, {'expected_version': 2, 'archived': True})[0], 409)
        self.assertEqual(self.request('DELETE', path, {'expected_version': 2})[0], 409)
        session.busy = False
        self.assertEqual(self.request('PUT', path, {'expected_version': 2, 'archived': True})[0], 200)
        self.assertEqual(self.manager.message(session.session_id, 'no'), 'archived')
        second = SessionManager(self.server.broker, self.server.announce, Path(self.tmp.name), '', 'hook', store=open_store(self.path))
        self.addCleanup(second.store.close); self.addCleanup(second.close)
        self.assertTrue(second.sessions[session.session_id].archived)
        self.assertTrue(second.sessions[session.session_id].pinned)
        self.assertEqual(self.request('DELETE', path, {'expected_version': 3})[0], 200)
        self.manager.add_line(session, 'agent', 'late')
        self.manager.save(session)
        self.assertEqual(self.manager.store.execute('SELECT COUNT(*) FROM own_sessions').fetchone()[0], 0)
        self.assertEqual(self.manager.store.execute('SELECT COUNT(*) FROM own_session_lines').fetchone()[0], 0)
        self.assertEqual(self.manager.store.execute('SELECT COUNT(*) FROM session_management').fetchone()[0], 0)

    def test_a_delete_that_fails_in_either_store_leaves_the_conversation_listed_and_the_next_removes_all_of_it(self):
        self.record()
        item = self.conversations()[0]
        path = '/conversations/' + item['id']
        body = {'expected_version': item['revision']}
        runs = self.server.runs
        runs.begin('turn-original', item['id'], self.server.character, 1)
        old_task(self.history.db, 'task-original', 'TITLE')
        runs.finish('turn-original', 'completed', task_id='task-original')
        trace = self.server._open_trace('turn-original', 1, 'text', 'deleted trace', detached=True)
        self.server.feed.publish('agent_item', {'run_id': 'turn-original', 'text_delta': 'deleted item'})
        self.server.feed.publish('agent_item', {'run_id': 'retained', 'text_delta': 'retained item'})
        runs.db.execute('PRAGMA query_only=ON')
        try:
            with patch.object(self.server, 'handle_error'):
                self.assertEqual(self.request('DELETE', path, body)[0], 500)
        finally:
            runs.db.execute('PRAGMA query_only=OFF')
        # Then the shared store fails, once the run store forgot the run.
        with patch('personal.history.forget_index', side_effect=OSError), patch.object(self.server, 'handle_error'):
            self.assertEqual(self.request('DELETE', path, body)[0], 500)
        self.assertEqual(runs.db.execute('SELECT COUNT(*) FROM character_runs').fetchone()[0], 0)
        self.assertEqual([c['id'] for c in self.conversations()], [item['id']])
        self.assertEqual(self.request('DELETE', path, {'expected_version': body['expected_version'] + 1}),
                         (409, {'error': 'version_conflict'}))
        self.assertEqual(self.request('DELETE', path, body), (200, {'deleted': True}))
        self.assertEqual(self.history.search('original', self.server.character, 5), [])
        self.assertNotIn(item['id'], [c['id'] for c in self.conversations()])
        self.assertEqual(self.history.db.execute('SELECT * FROM tasks').fetchall(), [])
        self.assertNotIn('deleted trace', str(self.server.trace.turn(trace['trace_id'], with_text=True)))
        self.assertNotIn('deleted trace', str(self.server.diag.since(0)))
        self.assertNotIn('deleted item', str(self.server.feed.since(0)))
        self.assertIn('retained item', str(self.server.feed.since(0)))
        self.assertEqual(self.request('DELETE', path, body), (200, {'deleted': True}))  # a retry after a lost answer

    def test_a_deletion_of_a_topic_changed_meanwhile_stops_no_work_of_it(self):
        topic = self.conversations()[0]
        with patch.object(self.server.character_agent, 'end_waiting') as stopped:
            self.assertEqual(self.request('DELETE', '/conversations/' + topic['id'], {'expected_version': topic['revision'] + 1}),
                             (409, {'error': 'version_conflict'}))
            stopped.assert_not_called()

    def test_a_topic_deleted_while_its_page_is_read_is_no_invalid_request(self):
        self.record()
        topic, turns = self.conversations()[0], self.history.conversations.turns
        def read(*args):
            page = turns(*args)
            self.request('DELETE', '/conversations/' + topic['id'], {'expected_version': topic['revision']})
            return page
        with patch.object(self.history.conversations, 'turns', read):
            self.assertEqual(self.request('GET', f"/conversations/{topic['id']}/turns")[0], 200)

    def test_a_message_that_waited_while_agentd_closed_is_not_taken(self):
        topic, answers = self.conversations()[0]['id'], []
        sending = threading.Thread(target=lambda: answers.append(self.request('POST', f'/conversations/{topic}/messages', {'text': '你好'})))
        with patch.object(self.server, 'say', return_value=(202, {})) as said, patch.object(self.server, 'closing', False):
            with self.server._switch_lock:
                sending.start()
                time.sleep(.3)  # until the request waits for the lock
                self.server.closing = True
            sending.join(10)
        said.assert_not_called()
        self.assertEqual(answers, [(503, {'error': 'unavailable'})])

    def test_deleting_a_topic_removes_only_its_own_unread_report_and_replay(self):
        def report(name):
            self.history.record(turn_id=name, source='proactive', character_id=self.server.character, persona_revision='1',
                                user_text='', reply=name, state='completed', started_at=1)

        post = '/desktop/inbox/unread'
        report('opened')
        self.server.inbox.add_unread({'kind': 'line', 'id': 'opened', 'text': 'opened'})
        self.assertEqual(self.request('POST', post + '/open')[1]['item']['conversation_id'], self.history.conversations.active)
        report('gone')
        report('shared')
        report('different')
        gone = self.conversations()[0]
        current = self.request('POST', '/conversations', {})[1]
        report('shared')
        report('kept')
        for item in ({'kind': 'line', 'id': 'kept', 'text': 'kept'},
                     {'kind': 'thought', 'id': 'thought', 'text': 'an idea'},
                     {'kind': 'line', 'id': 'shared', 'text': 'shared'},
                     {'kind': 'line', 'id': 'different', 'text': 'something else'}):
            self.assertEqual(self.request('POST', post, item)[0], 200)
        last = {'kind': 'line', 'id': 'gone', 'text': ' gone ', 'conversation_id': gone['id']}
        self.assertEqual(self.request('POST', post, last)[1]['unread'], {'count': 5, 'text': ' gone '})
        self.assertEqual(self.request('DELETE', '/conversations/' + gone['id'], {'expected_version': gone['revision']})[0], 200)
        self.assertNotIn(' gone ', str(self.server.feed.since(0)))
        self.assertNotIn('opened', str(self.server.feed.since(0)))
        # A report the bubble sent just before the deletion can also arrive afterwards.
        with patch.object(self.history.conversations, 'exists', side_effect=sqlite3.OperationalError('busy')):
            self.assertEqual(self.request('POST', post, last)[0], 503)
        self.assertEqual(self.request('POST', post, last)[1]['unread'], {'count': 4, 'text': 'something else'})
        opened = [self.request('POST', post + '/open')[1]['item'] for _ in range(4)]
        self.assertEqual([item['id'] for item in opened], ['different', 'shared', 'thought', 'kept'])
        self.assertEqual(opened[-1]['conversation_id'], current['id'])

    def test_an_unread_copy_is_not_restored_after_a_file_error_on_delete_even_across_a_restart(self):
        from daemon.inbox import Inbox, atomic_write_json
        path, inbox = Path(self.tmp.name) / 'inbox.json', self.server.inbox
        inbox.keep(path, 'launch')
        self.history.record(turn_id='own', source='proactive', character_id=self.server.character, persona_revision='1',
                            user_text='', reply='private words', state='completed', started_at=1)
        inbox.add_unread({'kind': 'line', 'id': 'own', 'text': 'private words'})
        topic = self.conversations()[0]
        delete = ('DELETE', '/conversations/' + topic['id'], {'expected_version': topic['revision']})
        before = path.read_bytes()
        self.assertEqual(self.request('DELETE', delete[1], {'expected_version': topic['revision'] + 1})[0], 409)
        with patch('daemon.inbox.atomic_write_json', side_effect=OSError), patch.object(self.server, 'handle_error'):
            self.assertEqual(self.request(*delete)[0], 500)
        self.assertEqual(self.history.conversations.get(topic['id'])['turn_count'], 1)
        self.assertEqual(path.read_bytes(), before)

        def save(name, data, **options):
            if not data['unread']:
                raise OSError('file busy')
            atomic_write_json(name, data, **options)

        with patch('daemon.inbox.atomic_write_json', save), patch.object(self.server, 'handle_error'):
            code, error = self.request(*delete)
            self.assertEqual(code, 500, error)
        self.assertIsNone(inbox.open_unread())
        self.assertNotIn('private words', str(self.server.feed.since(0)))
        saved = path.read_bytes()
        self.assertIn(b'private words', saved)
        restart = path.with_name('restart.json')
        restart.write_bytes(saved)
        again = Inbox(lambda *_: None)
        again.keep(restart, 'launch')
        again.finish_deletes(self.history.conversations)
        self.assertIsNone(again.open_unread())
        self.assertNotIn(b'private words', restart.read_bytes())
        self.assertEqual(self.request(*delete)[0], 200)
        self.assertNotIn(b'private words', path.read_bytes())

    def test_a_failed_turn_says_why_from_its_run_else_its_trace(self):
        ident = self.conversations()[0]['id']
        runs = self.server.runs
        for turn_id, state in (('ok', 'completed'), ('run', 'failed'), ('plain', 'failed'), ('traced', 'failed'), ('lost', 'failed')):
            self.history.record(turn_id=turn_id, source='text', character_id=self.server.character, persona_revision='1',
                                user_text='hi', reply='', state=state, started_at=1)
        detail = 'https://api.example/v1: 401'
        for turn_id, result in (('run', {'error': 'sdk_error', 'failure': {'code': 'credentials_rejected', 'detail': detail}}),
                                ('plain', {'error': 'scope_revoked', 'failure': {'code': 'unknown'}})):
            runs.begin(turn_id, ident, 'aster', 1)
            runs.finish(turn_id, 'failed', result=result)
        self.server._turn_settled(self.server._open_trace('traced', 1, 'text', 'hi', detached=True), 'failed', 0.0, ValueError('timeout'))
        turns = self.request('GET', f'/conversations/{ident}/turns')[1]['turns']
        self.assertEqual({t['turn_id']: t.get('failure', '-') for t in turns}, {
            'ok': '-', 'run': {'code': 'credentials_rejected', 'detail': detail}, 'plain': {'code': 'scope_revoked', 'detail': None},
            'traced': {'code': failure(ValueError('timeout'))[0], 'detail': None}, 'lost': None})

    def test_deleting_a_topic_keeps_open_streams_and_tells_them_which_topic_went(self):
        gone = self.conversations()[0]['id']
        self.server.feed.publish('turn_accepted', {'line_id': 'turn-gone', 'conversation_id': gone, 'user_text': 'deleted ask'})
        self.server.feed.publish('line', {'line_id': 'turn-gone', 'conversation_id': gone, 'text_delta': 'deleted words', 'final': False})
        self.server.feed.publish('line', {'line_id': 'turn-gone', 'conversation_id': gone, 'text_delta': 'deleted end', 'final': True,
                                          'error': 'model_error', 'detail': 'deleted detail', 'intents': ['deleted intent'],
                                          'guide_actions': [{'kind': 'ask_followup', 'question': 'deleted follow-up'}]})
        code, kept = self.request('POST', '/conversations', {})
        self.assertEqual(code, 201)
        epoch = self.server.feed.stream_epoch
        conn, response = self.open_feed()
        self.addCleanup(conn.close)
        self.next_item(response)  # the stream frame
        item = [c for c in self.conversations() if c['id'] == gone][0]
        self.assertEqual(self.request('DELETE', '/conversations/' + gone, {'expected_version': item['revision']}), (200, {'deleted': True}))
        self.server.feed.publish('line', {'line_id': 'turn-kept', 'conversation_id': kept['id'], 'text_delta': 'kept words', 'final': True})
        deleted = self.next_event(response)
        self.assertEqual((deleted['event'], json.loads(deleted['data'])['action'], json.loads(deleted['data'])['conversation_id']),
                         ('conversation', 'deleted', gone))
        self.assertEqual(json.loads(self.next_event(response)['data'])['id'], None)  # any of the work may have gone with it
        self.assertEqual(json.loads(self.next_event(response)['data'])['text_delta'], 'kept words')
        # a reconnecting client is replayed the deleted topic's line end alone, without its words
        self.assertEqual(self.server.feed.stream_epoch, epoch)
        replay = self.server.feed.since(0)
        self.assertNotIn('deleted', json.dumps([i['data'] for i in replay if i['event'] != 'conversation']))
        self.assertEqual([(i['data']['final'], i['data']['text_delta']) for i in replay
                          if i['event'] == 'line' and i['data']['line_id'] == 'turn-gone'], [(True, '')])

    def test_a_deletion_an_earlier_version_left_unfinished_is_finished_at_start(self):
        from daemon.start_agent import finish_old_deletions
        runs, ident = self.server.runs, 'a' * 32
        runs.accepts_run = lambda _: True
        for run_id in ('left', 'kept'):
            runs.begin(run_id, ident if run_id == 'left' else 'b' * 32, 'aster', 1)
        with self.history.db as db:
            db.executemany('INSERT INTO conversation_settings VALUES(?,?)', [
                ('delete:pending:' + ident, json.dumps({'revision': 1, 'character': 'aster', 'run_ids': ['left']})),
                ('delete:done:' + 'c' * 32, '{}')])
        finish_old_deletions(self.history.db, runs)
        self.assertEqual([run['run_id'] for run in runs.list()], ['kept'])
        self.assertEqual(self.history.db.execute("SELECT 1 FROM conversation_settings WHERE key GLOB 'delete:*'").fetchall(), [])

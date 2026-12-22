"""Product HTTP + persistence regressions for the native agent control panel."""
import json
import sqlite3
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from personal.history import PAGE_MAX, History
from personal import conversation_deletion
from sessions.own import OwnSession, SessionManager
from infra.store import open_store
from character_agent.services.store import RunStore
from traces.trace_store import TraceStore
from daemon.stack_view import StackView
import test_server
import test_stack_view


def history_rows(history):
    """Every history row as stored, oldest first."""
    return history.page(limit=PAGE_MAX, stored=True)[0][::-1]


class ControlPanelTest(test_server.FeedServerCase):
    request = test_server.ServerTest.request

    def setUp(self):
        super().setUp()
        self.server.character_agent = None  # these routes' paths without a character agent
        self.port = self.server.server_port
        self.addCleanup(self.tmp.cleanup)
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'test.sqlite'
        self.server.history = self.history = History(open_store(self.path), character_id=self.server.character)
        self.addCleanup(self.history.db.close)
        self.manager = SessionManager(self.server.broker, self.server.announce, Path(self.tmp.name), '', 'hook', 10, store=open_store(self.path))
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
        self.assertEqual(self.history.window(self.server.character, 10, {})[0][0]['content'], 'original')
        restarted = History(open_store(self.path), character_id=self.server.character)
        self.addCleanup(restarted.db.close)
        self.assertEqual(restarted.conversations.active, first['id'])
        self.assertEqual(len(restarted.conversations.list()), 2)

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
        self.assertEqual(history_rows(self.history), [])
        self.assertEqual(self.history.search('original', skip_recent=0), [])
        self.assertEqual(self.request('GET', path + '/turns')[0], 404)

    def test_auth_validation_and_busy_do_not_mutate_or_cancel(self):
        item = self.conversations()[0]
        path = '/conversations/' + item['id']
        for method, suffix, body in [('GET', '', None), ('POST', '', {}), ('PUT', '/' + item['id'], {'expected_version': 1, 'pinned': True}), ('DELETE', '/' + item['id'], {'expected_version': 1})]:
            self.assertEqual(self.request(method, '/conversations' + suffix, body, token='wrong')[0], 401)
        generation = self.server.history_generation
        for body in ({'expected_version': True, 'pinned': True}, {'expected_version': 1, 'pinned': 1}, {'expected_version': 1, 'title': ''}, {'expected_version': 1, 'extra': 3}):
            self.assertEqual(self.request('PUT', path, body)[0], 400)
        event = threading.Event()
        self.server._live_lines.add(event)
        self.assertTrue(self.request('GET', '/conversations')[1]['busy'])
        self.assertEqual(self.request('POST', '/conversations', {})[0], 409)
        self.assertEqual(self.request('DELETE', path, {'expected_version': 1})[0], 409)
        self.assertEqual(self.request('PUT', path, {'expected_version': 1, 'archived': True})[0], 409)
        self.server._live_lines.remove(event)
        self.assertEqual(self.server.history_generation, generation)

    def test_cursor_and_clear_remove_metadata_and_do_not_rehydrate_deleted_turns(self):
        item = self.conversations()[0]
        for i in range(6): self.record(str(i))
        path = '/conversations/' + item['id'] + '/turns'
        page = self.request('GET', path + '?limit=2')[1]
        self.assertEqual([r['user_text'] for r in page['turns']], ['4', '5'])
        older = self.request('GET', path + '?limit=2&before=' + str(page['before']))[1]
        self.assertEqual([r['user_text'] for r in older['turns']], ['2', '3'])
        self.assertEqual(self.request('GET', path + '?limit=201')[0], 400)
        self.assertEqual(self.request('GET', path + '?before=oops')[0], 400)
        self.history.clear()
        self.assertEqual(len(self.conversations()), 1)
        self.assertNotEqual(self.conversations()[0]['id'], item['id'])
        self.assertEqual(self.history.db.execute('SELECT COUNT(*) FROM conversation_turns').fetchone()[0], 0)

    def test_clear_erases_the_delivery_index_and_character_tasks_as_deleting_a_conversation_does(self):
        from character_agent.services.deliveries import DeliveryService
        from character_agent.services.jobs import JobStore
        from personal.memory import Memory
        from sessions.tasks import TaskLedger
        conversation = self.conversations()[0]
        runs = RunStore(Path(self.tmp.name) / 'task-runs.sqlite')
        self.addCleanup(runs.close)
        memory = Memory(self.history.db, lock=self.history.lock)
        jobs = JobStore(memory)
        task_db = open_store(self.path)
        self.addCleanup(task_db.close)
        tasks = TaskLedger(task_db)
        deliveries = DeliveryService(memory, runs, tasks, jobs, validate_scope=lambda scope_id: None)
        for ident, target in (('chat', 'character'), ('coding', 'codex')):
            tasks.create(ident, target, self.tmp.name, ident.upper(), 'workspace_write')
            for state in ('approved', 'running', 'returned', 'verifying', 'needs_review'):
                tasks.transition(ident, state)
        runs.begin('run-chat', conversation['id'], 'aster', 1, delivery_eligible=True)
        runs.finish('run-chat', 'completed', task_id='chat', result={'artifacts': []})
        deliveries.produce('run-chat')
        done = jobs.submit('DONE', {'character_id': 'aster'}, conversation_id=conversation['id'])
        jobs.claim()
        jobs.settle(done['job_id'], 'needs_review', {'task_id': 'chat'}, expected_run_id=done['run_id'])
        live = jobs.submit('LIVE', {'character_id': 'aster'}, conversation_id=conversation['id'])
        self.history.clear()
        count = lambda table: self.history.db.execute('SELECT COUNT(*) FROM ' + table).fetchone()[0]
        self.assertEqual((count('personal_deliveries'), count('personal_delivery_events')), (0, 0))
        self.assertEqual([r[0] for r in self.history.db.execute('SELECT run_id FROM personal_job_runs')], [live['run_id']])
        self.assertIsNone(tasks.get('chat'))
        self.assertEqual(task_db.execute("SELECT COUNT(*) FROM task_events WHERE task_id='chat'").fetchone()[0], 0)
        self.assertIsNotNone(tasks.get('coding'))

    def test_send_passes_scope_id_and_rejects_a_bad_one(self):
        item = self.conversations()[0]
        path = '/conversations/' + item['id'] + '/messages'
        self.server.say = Mock(return_value=(202, {'line_id': 'line-1'}))
        self.assertEqual(self.request('POST', path, {'text': '汇总一下', 'scope_id': 'scope-1'})[0], 202)
        self.server.say.assert_called_once_with('汇总一下', conversation_id=item['id'], scope_id='scope-1')
        self.assertEqual(self.request('POST', path, {'text': 't', 'scope_id': 5}),
                         (400, {'error': 'invalid_payload', 'path': 'scope_id'}))
        for value in ('x' * 129, ''):
            self.assertEqual(self.request('POST', path, {'text': 't', 'scope_id': value}), (400, {'error': 'invalid_scope_id'}))
        self.assertEqual(self.server.say.call_count, 1)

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
        second = SessionManager(self.server.broker, self.server.announce, Path(self.tmp.name), '', 'hook', 10, store=open_store(self.path))
        self.addCleanup(second.store.close); self.addCleanup(second.close)
        self.assertTrue(second.sessions[session.session_id].archived)
        self.assertTrue(second.sessions[session.session_id].pinned)
        self.assertEqual(self.request('DELETE', path, {'expected_version': 3})[0], 200)
        self.manager.add_line(session, 'agent', 'late')
        self.manager.save(session)
        self.assertEqual(self.manager.store.execute('SELECT COUNT(*) FROM own_sessions').fetchone()[0], 0)
        self.assertEqual(self.manager.store.execute('SELECT COUNT(*) FROM own_session_lines').fetchone()[0], 0)
        self.assertEqual(self.manager.store.execute('SELECT COUNT(*) FROM session_management').fetchone()[0], 0)

    def test_delete_retires_checkpoints_and_trace_text(self):
        self.record(); item = self.conversations()[0]
        runs = RunStore(Path(self.tmp.name) / 'runs.sqlite')
        self.addCleanup(runs.close)
        runs.begin('turn-original', runs.conversation_id, 'voice_a', 1)
        runs.checkpoint('turn-original', 'task1', {'task_id': 'task1', 'text': 'secret'})
        self.server.character_agent = SimpleNamespace(store=runs, busy=lambda: False, _lock=threading.RLock(), runtime=None, _runtime_config=None, on_configured=None)
        self.server.trace = TraceStore(self.history.db, producer_epoch=self.server.registry.epoch, lock=self.history.lock)
        trace = self.server._open_trace('turn-original', 1, 'text', 'deleted trace', detached=True)
        code, _ = self.request('DELETE', '/conversations/' + item['id'], {'expected_version': item['revision']})
        self.assertEqual(code, 200)
        self.assertIsNone(runs.get('turn-original'))
        self.assertIsNone(runs.load_checkpoint(run_id='turn-original'))
        self.assertNotIn('deleted trace', str(self.server.trace.turn(trace['trace_id'], with_text=True)))
        self.server.trace = None; self.server.character_agent = None

    def test_delete_retries_after_run_store_write_fails(self):
        self.record()
        item = self.conversations()[0]
        path = '/conversations/' + item['id']
        body = {'expected_version': item['revision']}
        runs = RunStore(Path(self.tmp.name) / 'runs.sqlite')
        self.addCleanup(runs.close)
        runs.begin('turn-original', item['id'], self.server.character, 1)
        self.server.character_agent = SimpleNamespace(store=runs, busy=lambda: False, _lock=threading.RLock(),
            runtime=None, _runtime_config=None, on_configured=None, close=lambda: None)
        self.addCleanup(setattr, self.server, 'character_agent', None)
        self.server.trace = TraceStore(self.history.db, producer_epoch=self.server.registry.epoch, lock=self.history.lock)
        trace = self.server._open_trace('turn-original', 1, 'text', 'deleted trace', detached=True)
        self.server.feed.publish('agent_item', {'run_id': 'turn-original', 'text_delta': 'deleted item'})
        self.server.feed.publish('agent_item', {'run_id': 'retained', 'text_delta': 'retained item'})
        runs.db.execute('PRAGMA query_only=ON')
        try:
            with patch.object(self.server, 'handle_error'):
                self.assertEqual(self.request('DELETE', path, body)[0], 500)
            self.assertEqual(self.history.search('original', skip_recent=0), [])
            self.assertIsNone(runs.get('turn-original'))
            self.assertEqual(runs.db.execute('SELECT COUNT(*) FROM character_runs').fetchone()[0], 1)
            self.assertNotIn('deleted trace', str(self.server.trace.turn(trace['trace_id'], with_text=True)))
            self.assertNotIn('deleted trace', str(self.server.diag.since(0)))
            self.assertNotIn('deleted item', str(self.server.feed.since(0)))
            self.assertIn('retained item', str(self.server.feed.since(0)))
            self.assertIsNotNone(self.history.db.execute('SELECT 1 FROM conversation_settings WHERE key=?',
                (conversation_deletion.PENDING + item['id'],)).fetchone())
        finally:
            runs.db.execute('PRAGMA query_only=OFF')
        self.assertEqual(self.request('DELETE', path, body), (200, {'deleted': True}))
        self.assertEqual(runs.db.execute('SELECT COUNT(*) FROM character_runs').fetchone()[0], 0)
        with patch.object(runs, 'forget_runs') as forget:
            self.assertEqual(self.request('DELETE', path, body), (200, {'deleted': True}))
            forget.assert_not_called()
        self.assertEqual(self.request('DELETE', path, {'expected_version': body['expected_version'] + 1}),
                         (409, {'error': 'version_conflict'}))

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
        self.assertEqual(json.loads(self.next_event(response)['data'])['text_delta'], 'kept words')
        # a reconnecting client is replayed the deleted topic's line end alone, without its words
        self.assertEqual(self.server.feed.stream_epoch, epoch)
        replay = self.server.feed.since(0)
        self.assertNotIn('deleted', json.dumps([i['data'] for i in replay if i['event'] != 'conversation']))
        self.assertEqual([(i['data']['final'], i['data']['text_delta']) for i in replay
                          if i['event'] == 'line' and i['data']['line_id'] == 'turn-gone'], [(True, '')])

    def test_deleting_a_topic_takes_its_delivery_cards_off_the_stack_and_keeps_the_others(self):
        gone = self.conversations()[0]['id']
        self.record('gone')
        code, kept = self.request('POST', '/conversations', {})
        self.assertEqual(code, 201)
        self.record('kept')
        sources = test_stack_view.Sources()
        rows = sources.rows['tasks'] = [test_stack_view.produced('gone-card'), test_stack_view.produced('kept-card')]
        for row, run in zip(rows, ('turn-gone', 'turn-kept')):
            row['delivery']['run_id'] = run
        rows[1]['delivery']['summary'] = '另一份'
        settings = {'modes': dict(test_stack_view.MODES), 'system': False, 'hidden': False}
        view = self.server.stack_view = StackView(self.server.feed.publish, sources, lambda: settings)
        view.refresh()
        epoch = self.server.feed.stream_epoch
        conn, response = self.open_feed()
        self.addCleanup(conn.close)
        self.next_item(response)  # the stream frame
        item = [c for c in self.conversations() if c['id'] == gone][0]
        self.assertEqual(self.request('DELETE', '/conversations/' + gone, {'expected_version': item['revision']}), (200, {'deleted': True}))
        self.server.feed.publish('line', {'line_id': 'turn-kept', 'conversation_id': kept['id'], 'text_delta': 'kept words', 'final': True})
        seen = {}
        while 'line' not in seen:
            event = self.next_event(response)
            seen[event['event']] = json.loads(event['data'])
        self.assertIn('conversation', seen)
        self.assertEqual([c['id'] for c in seen.get('stack', {'cards': [{'id': 'no stack event'}]})['cards']], ['d-kept-card'])
        self.assertEqual(self.server.feed.stream_epoch, epoch)
        self.assertEqual([c['id'] for c in view.view()['cards']], ['d-kept-card'])
        self.assertNotIn('写好了', json.dumps([view.view(), self.server.feed.since(0)], ensure_ascii=False))

    def test_deleting_a_topic_keeps_an_open_diag_stream_and_leaves_its_turns_out_of_the_replay(self):
        gone = self.conversations()[0]['id']
        self.record('gone')
        code, kept = self.request('POST', '/conversations', {})
        self.assertEqual(code, 201)
        self.server.diag.publish('trace', {'turn_id': 'turn-gone', 'detail': 'deleted words'})
        self.server.diag.publish('trace', {'turn_id': 'turn-kept', 'detail': 'kept words'})
        epoch = self.server.diag.stream_epoch
        conn = test_server.http.client.HTTPConnection('127.0.0.1', self.port, timeout=test_server.support.HANG)
        self.addCleanup(conn.close)
        conn.request('GET', '/diag/stream', headers={'Authorization': f'Bearer {test_server.UI}'})
        response = conn.getresponse()
        self.assertEqual(self.next_item(response)['event'], 'state')
        item = [c for c in self.conversations() if c['id'] == gone][0]
        self.assertEqual(self.request('DELETE', '/conversations/' + gone, {'expected_version': item['revision']}), (200, {'deleted': True}))
        self.server.diag.publish('trace', {'turn_id': 'turn-after', 'detail': 'after words'})
        event = self.next_item(response)
        while event['event'] != 'trace':  # a `state` may come between
            event = self.next_item(response)
        self.assertEqual(json.loads(event['data'])['detail'], 'after words')
        self.assertEqual(self.server.diag.stream_epoch, epoch)
        replay = json.dumps(self.server.diag.since(0))
        self.assertNotIn('deleted words', replay)
        self.assertIn('kept words', replay)

    def test_failed_intent_write_keeps_the_conversation_and_fts_visible(self):
        self.record()
        item = self.conversations()[0]
        path, body = '/conversations/' + item['id'], {'expected_version': item['revision']}
        self.history.db.set_authorizer(lambda action, table, *args:
            sqlite3.SQLITE_DENY if action == sqlite3.SQLITE_INSERT and table == 'conversation_settings'
            else sqlite3.SQLITE_OK)
        try:
            with patch.object(self.server, 'handle_error'):
                self.assertEqual(self.request('DELETE', path, body)[0], 500)
            self.assertEqual(self.conversations(), [item])
            self.assertEqual(len(self.history.search('original', skip_recent=0)), 1)
            self.assertEqual(self.request('GET', path + '/turns')[0], 200)
        finally:
            self.history.db.set_authorizer(None)
        self.assertEqual(self.request('DELETE', path, body), (200, {'deleted': True}))

    def test_conversation_delete_removes_private_run_items(self):
        from test_run_items import item as run_item
        conversation = self.conversations()[0]
        runs = RunStore(Path(self.tmp.name) / 'runs.sqlite')
        self.addCleanup(runs.close)
        runs.begin('run', conversation['id'], 'voice_a', 1)
        runs.item(run_item())
        self.server.character_agent = SimpleNamespace(store=runs, busy=lambda: False,
            _lock=threading.RLock(), runtime=None, _runtime_config=None, on_configured=None)
        code, _ = self.request('DELETE', '/conversations/' + conversation['id'], {'expected_version': 1})
        self.assertEqual(code, 200)
        self.assertEqual(runs.db.execute('SELECT COUNT(*) FROM character_run_items').fetchone()[0], 0)
        self.server.character_agent = None

    def test_deleted_owned_session_does_not_reappear_through_late_hooks(self):
        session = OwnSession('claude', self.tmp.name, 'original')
        session.native_id = 'native-alias'
        self.manager.sessions[session.session_id] = session
        self.manager.save(session)
        def hook(name):
            return self.request('POST', '/hook/claude', {'hook_event_name': name, 'session_id': session.native_id, 'cwd': self.tmp.name}, token=test_server.HOOK)
        self.assertEqual(hook('SessionStart')[0], 200)
        self.assertEqual(len(self.request('GET', '/sessions')[1]['sessions']), 1)
        self.assertEqual(self.request('DELETE', '/sessions/' + session.session_id, {'expected_version': 1})[0], 200)
        self.assertEqual(hook('Stop')[0], 200)
        self.assertEqual(self.request('GET', '/sessions')[1]['sessions'], [])
        self.assertEqual(hook('UserPromptSubmit')[0], 200)
        self.assertEqual(self.request('GET', '/sessions')[1]['sessions'], [])  # no longer its own: its hooks go


from test_history_server import HistoryServerCase


class ConversationDeliveryTest(HistoryServerCase):
    def test_real_say_entrypoint_and_window_switch_do_not_deadlock_or_mix_context(self):
        first = self.server.history.conversations.list()[0]
        def send(ident, text):
            conn, response = self.open_feed()
            try:
                code, _ = self.request('POST', '/conversations/' + ident + '/messages', {'text': text})
                self.assertEqual(code, 202)
                self.lines_until_final(response)
            finally: conn.close()
        send(first['id'], 'first-thread')
        self.assertEqual(len(self.server.history.window(self.server.character, 10, {})), 1)
        code, second = self.request('POST', '/conversations', {})
        self.assertEqual(code, 201)
        send(second['id'], 'second-thread')
        self.assertEqual(self.past()[0], 'second-thread')
        self.assertNotIn('first-thread', self.past())
        first = self.server.history.conversations.get(first['id'])
        code, _ = self.request('POST', '/conversations/' + first['id'] + '/activate', {'expected_version': first['revision']})
        self.assertEqual(code, 200)
        self.assertEqual(self.server.mouth.history[0][0]['content'], 'first-thread')


if __name__ == '__main__': unittest.main()

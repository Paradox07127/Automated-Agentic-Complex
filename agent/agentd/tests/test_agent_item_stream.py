"""Live item display and final-only speech/history through the product delivery path."""
import asyncio
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from brain.egress import EgressPolicy
from brain.provider import Mouth
from character_agent.harness.codex_runner import CodexRunner
from character_agent.routes.http import route
from character_agent.integration import CharacterAgentController
from personal.history import PAGE_MAX, History
from personal.memory import Memory
from daemon.agentd_server import AgentdServer
from api.handler import Handler
from infra.store import open_store
from sessions.tasks import TaskLedger
from support import enable_plugins, dev_character
from test_character_agent_runtime import FakeSession
from test_run_items import item
import test_server


def history_rows(history):
    """Every history row as stored, oldest first."""
    return history.page(limit=PAGE_MAX, stored=True)[0][::-1]


def text_item(ident, text, phase='final', kind='assistant_text'):
    fields = {'item_id': ident, 'kind': kind, 'phase': phase}
    yield {'type': 'item', **fields, 'status': 'started'}
    for part in text:
        yield {'type': 'text_delta' if kind == 'assistant_text' else 'item',
               **fields, 'status': 'delta', 'text': part}
    yield {'type': 'item', **fields, 'status': 'completed'}


class AgentItemStreamTests(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, "personal_agent", "harness_bridge")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        with patch('daemon.agentd_server.ThreadingHTTPServer.__init__', return_value=None):
            self.server = AgentdServer(('127.0.0.1', 0), 'fixture-hook', 'fixture-ui')
        self.addCleanup(self.stop_server)
        self.db = open_store(root / 'domain.sqlite')
        self.addCleanup(self.db.close)
        s = self.server
        lock = threading.RLock()
        s.history, s.memory, s.tasks = History(self.db, lock=lock, character_id="birch"), Memory(self.db, lock=lock), TaskLedger(self.db, lock=lock)
        s.egress = EgressPolicy()
        s.mouth = Mouth(**dev_character())
        s.speech = test_server.FakeRelay()
        self.frames = []
        self.controller = s.character_agent = CharacterAgentController(s, root, session_factory=self.factory)
        self.addCleanup(self.controller.workspace.close)
        self.addCleanup(self.controller.store.close)
        self.addCleanup(self.controller.close)
        self.controller.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {'runtimes': [], 'scanned_at': 0})
        self.controller.configure({'backend': 'pi', 'runtime_source': 'bundled'})

    def stop_server(self):
        self.server._stopped.set()
        self.server._ticker.join(2)

    def factory(self, definitions):
        return FakeSession(lambda *args: iter(self.frames))

    def deliver(self, remember=True):
        s = self.server
        cancel = threading.Event()
        trace = s._open_trace('run', s.turn_generation, 'text', 'Question', remember=remember)
        trace['conversation_id'] = s._active_conversation()
        s._run_character_line('run', 'Question', cancel, s.turn_generation, trace=trace, remember=remember)

    def events(self, kind):
        return [e['data'] for e in self.server.feed.since(0) if e['event'] == kind]

    def assert_item_text(self):
        frames = self.events('agent_item')
        self.assertTrue(frames, 'normalized items never reached the feed')
        rows = self.controller.store.items('run')
        for row in rows:
            published = [e for e in frames if e['item_id'] == row['item_id']]
            self.assertEqual(''.join(e.get('text_delta', '') for e in published), row['text'])
            self.assertTrue(all(e['item_seq'] == row['seq'] for e in published))
            self.assertTrue(all(e['run_id'] == 'run' and e['conversation_id'] ==
                                self.controller.store.get('run')['conversation_id'] for e in published))
            self.assertTrue(all({'kind', 'phase', 'status', 'name', 'summary', 'parent_item_id'} <= e.keys()
                                for e in published))
            self.assertTrue(all('text_delta' not in e for e in published if e['status'] != 'delta' or
                                e['kind'] not in ('assistant_text', 'reasoning_summary')))
            self.assertEqual(published[-1]['status'], row['status'])
        return rows

    def assert_final_delivery(self, final_id):
        rows = self.assert_item_text()
        final = next(r for r in rows if r['item_id'] == final_id)
        self.assertEqual(final['text'], 'Done')
        said = 'Checking\n\nDone'  # the commentary before the final answer is said first, once
        lines = self.events('line')
        self.assertEqual(''.join(e['text_delta'] for e in lines), said)
        self.assertEqual(lines[-1]['final_item_id'], final_id)
        self.assertEqual([turn[1]['content'] for turn in self.server.mouth.history], [said])
        history = history_rows(self.server.history)
        self.assertEqual(len(history), 1)
        self.assertEqual(history[0]['reply'], said)
        self.assertEqual(''.join(c[2] for c in self.server.speech.calls if c[0] == 'speak').count('Done'), 1)

    def held_answer(self, first, rest, final_text):
        """Delivers a run whose final answer sends first, then waits for the returned release before rest."""
        blocked, release = threading.Event(), threading.Event()
        fields = {'item_id': 'answer', 'kind': 'assistant_text', 'phase': 'final'}
        def frames():
            yield {'type': 'item', **fields, 'status': 'started'}
            yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': first}
            blocked.set()
            release.wait(5)
            for part in rest:
                yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': part}
            yield {'type': 'item', **fields, 'status': 'completed'}
            yield {'type': 'result', 'success': True, 'final_text': final_text}
        self.frames = frames()
        worker = threading.Thread(target=self.deliver, daemon=True)
        worker.start()
        self.addCleanup(worker.join, 5)
        self.addCleanup(release.set)
        self.assertTrue(blocked.wait(2))
        return release, worker

    def wait_lines(self, predicate, seconds=1.0):
        deadline = time.monotonic() + seconds
        while not predicate(self.events('line')) and time.monotonic() < deadline:
            time.sleep(0.01)
        return self.events('line')

    def test_first_answer_delta_reaches_line_and_speech_before_the_run_ends(self):
        release, worker = self.held_answer('我先说第一句。', ['然后再说第二句。'], '我先说第一句。然后再说第二句。')
        lines = self.wait_lines(lambda lines: lines)
        self.assertEqual([e['text_delta'] for e in lines], ['我先说第一句。'])
        self.assertTrue(lines[0]['speak'])
        self.assertFalse(lines[0]['final'])
        spoken = lambda: [c for c in self.server.speech.calls if c[0] == 'speak']
        deadline = time.monotonic() + 1
        while not spoken() and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(spoken(), [('speak', 'run', '我先说第一句。')])
        release.set()
        worker.join(5)
        self.assertFalse(worker.is_alive())
        lines = self.events('line')
        self.assertEqual(''.join(e['text_delta'] for e in lines), '我先说第一句。然后再说第二句。')
        self.assertEqual(lines[-1]['final_item_id'], 'answer')
        self.assertIsNone(lines[-1]['error'])
        self.assertEqual([c for c in self.server.speech.calls if c[0] == 'speak'],
                         [('speak', 'run', '我先说第一句。'), ('speak', 'run', '然后再说第二句。')])
        self.assertEqual([turn[1]['content'] for turn in self.server.mouth.history], ['我先说第一句。然后再说第二句。'])
        self.assertEqual(history_rows(self.server.history)[0]['reply'], '我先说第一句。然后再说第二句。')

    def two_messages(self, final_text):
        """What the line and the mouth's history got of a run of two messages whose final text is final_text; the
        runner joins its messages without a gap and does not stream a retried message that says something else."""
        self.frames = iter([*text_item('m1', ['Checking the file.']), *text_item('m2', ['It is safe']),
                            {'type': 'result', 'success': True, 'final_text': final_text}])
        self.deliver()
        return ''.join(e['text_delta'] for e in self.events('line')), self.server.mouth.history[-1][1]['content']

    def test_a_retry_that_says_something_else_does_not_show_the_earlier_message_again(self):
        said = 'Checking the file.\n\nIt is safe\n\nNo.'
        self.assertEqual(self.two_messages('Checking the file.No.'), (said, said))

    def test_two_messages_with_no_retry_are_each_shown_once(self):
        said = 'Checking the file.\n\nIt is safe'
        self.assertEqual(self.two_messages('Checking the file.It is safe'), (said, said))

    def test_each_streamed_delta_has_its_markers_taken_out_before_it_is_shown(self):
        release, worker = self.held_answer('[intent:greet]你好。', ['[intent:explain]我看看。'],
                                           '[intent:greet]你好。[intent:explain]我看看。')
        lines = self.wait_lines(lambda lines: lines)
        self.assertEqual([(e['text_delta'], e['intents']) for e in lines], [('你好。', ['greet'])])
        release.set()
        worker.join(5)
        lines = [e for e in self.events('line') if e['text_delta'] or e['intents']]
        self.assertEqual([(e['text_delta'], e['intents']) for e in lines], [('你好。', ['greet']), ('我看看。', ['explain'])])
        self.assertNotIn('[', ''.join(c[2] for c in self.server.speech.calls if c[0] == 'speak'))
        self.assertEqual(history_rows(self.server.history)[0]['reply'], '你好。我看看。')

    def test_temporary_interrupted_run_publishes_items_without_persisting_edges_or_flush(self):
        blocked, release = threading.Event(), threading.Event()
        def frames():
            yield {'type': 'item', 'item_id': 'answer', 'kind': 'assistant_text', 'status': 'started'}
            yield {'type': 'text_delta', 'item_id': 'answer', 'kind': 'assistant_text',
                   'status': 'delta', 'text': 'Private'}
            blocked.set()
            release.wait(3)
            yield {'type': 'result', 'success': True, 'final_text': 'Private'}
        self.frames = frames()
        worker = threading.Thread(target=lambda: self.deliver(remember=False), daemon=True)
        with patch.object(self.controller.store, 'item', wraps=self.controller.store.item) as persist:
            worker.start()
            try:
                self.assertTrue(blocked.wait(2))
                self.controller.runtime.cancel('client_cancel', interrupted=True)
            finally:
                release.set()
                worker.join(3)
            self.assertFalse(worker.is_alive())
            self.assertEqual(self.controller.store.get('run')['state'], 'interrupted')
            self.assertEqual(''.join(e.get('text_delta', '') for e in self.events('agent_item')), 'Private')
            self.assertEqual(self.controller.store.items('run'), [])
            persist.assert_not_called()

    def test_fact_deletion_redacts_completed_run_items_and_items_route(self):
        fact = self.server.memory.add('Private preference', 'asserted_by_user', kind='preference')
        self.frames = [*text_item('answer', ['Private answer']),
                       {'type': 'result', 'success': True, 'final_text': 'Private answer'}]
        self.deliver()
        store = self.controller.store
        self.assertIn(fact, [d['id'] for d in store.get('run')['dependencies']])
        store.item(item('tool', 5, kind='tool_call', status='completed', summary='Private summary'))
        store.begin('older', 'conversation', 'character', 1)
        store.finish('older', 'completed', dependencies=store.get('run')['dependencies'])
        store.item(item(run_id='older', summary='Private summary'))
        store.begin('other', 'conversation', 'character', 1)
        store.item(item(run_id='other', summary='Unrelated summary'))
        before = {run: store.items(run) for run in ('run', 'older', 'other')}
        replies = []
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.json = lambda status, data: replies.append((status, data))
        handler.path = '/memory/facts/' + fact + '?expected_version=1&cascade='
        handler.route_match = SimpleNamespace(group=lambda _: fact)
        handler._memory_delete()
        self.assertEqual(replies[-1], (200, {'deleted': True}))
        for run in ('run', 'older'):
            self.assertEqual(store.items(run), [{**row, 'text': '', 'summary': None} for row in before[run]])
        self.assertEqual(store.items('other'), before['other'])
        handler._auth = lambda _: True
        self.assertTrue(route(handler, 'GET', '/agent/runs/run/items'))
        self.assertEqual(replies[-1][0], 200)
        self.assertNotIn('Private', json.dumps(replies[-1][1]))

    def test_fact_deletion_during_run_prevents_final_flush_restoring_item_content(self):
        fact = self.server.memory.add('Private preference', 'asserted_by_user', kind='preference')
        blocked, release = threading.Event(), threading.Event()
        def frames():
            yield {'type': 'item', 'item_id': 'answer', 'kind': 'assistant_text',
                   'status': 'started', 'summary': 'Private summary'}
            yield {'type': 'text_delta', 'item_id': 'answer', 'kind': 'assistant_text',
                   'status': 'delta', 'text': 'Private answer'}
            blocked.set()
            release.wait(3)
            yield {'type': 'result', 'success': True, 'final_text': 'Private answer'}
        self.frames = frames()
        worker = threading.Thread(target=self.deliver, daemon=True)
        worker.start()
        try:
            self.assertTrue(blocked.wait(2))
            self.assertEqual(self.controller.store.get('run')['dependencies'], [])
            replies = []
            handler = Handler.__new__(Handler)
            handler.server = self.server
            handler.json = lambda status, data: replies.append((status, data))
            handler.path = '/memory/facts/' + fact + '?expected_version=1&cascade='
            handler.route_match = SimpleNamespace(group=lambda _: fact)
            handler._memory_delete()
            self.assertEqual(replies[-1], (200, {'deleted': True}))
        finally:
            release.set()
            worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual(self.controller.store.get('run')['state'], 'interrupted')
        [row] = self.controller.store.items('run')
        self.assertEqual((row['kind'], row['status'], row['seq']), ('assistant_text', 'delta', 1))
        self.assertEqual((row['text'], row['summary']), ('', None))

    def test_codex_items_match_storage_and_only_final_is_delivered_once(self):
        async def collect():
            runner = CodexRunner()
            runner.active = {'id': 'run', 'cancelled': False}
            runner.thread_id = 'thread'
            frames, queue = [], asyncio.Queue()
            async def request(*args, **kwargs): return {'turn': {'id': 'turn'}}
            runner.client = SimpleNamespace(request=request, events=queue, next_event=queue.get)
            runner.emit = frames.append
            for ident, kind, phase, text in (('comment', 'agentMessage', 'commentary', 'Checking'),
                                             ('reason', 'reasoning', None, 'Summary'),
                                             ('answer', 'agentMessage', 'final_answer', 'Done')):
                value = {'id': ident, 'type': kind, 'phase': phase}
                queue.put_nowait({'method': 'item/started', 'params': {'item': value}})
                method = 'item/reasoning/summaryTextDelta' if kind == 'reasoning' else 'item/agentMessage/delta'
                for part in (text[:2], text[2:]):
                    queue.put_nowait({'method': method, 'params': {'itemId': ident, 'delta': part}})
                queue.put_nowait({'method': 'item/completed', 'params': {'item': {**value, 'text': text}}})
            queue.put_nowait({'method': 'turn/completed', 'params': {'turn': {'id': 'turn', 'status': 'completed'}}})
            await runner.run({'prompt': 'Question'})
            return frames
        self.frames = asyncio.run(collect())
        self.deliver()
        self.assert_final_delivery('answer')

    def test_task_plan_outputs_publish_only_for_accepted_calls(self):
        def script(session, prompt, options):
            yield from session.use(options, 'task_plan', {'title': 'Report', 'outputs': ['a.md', 'b.md']})
            yield from session.use(options, 'task_plan', {'title': 'Invalid', 'outputs': 'a.md'})
            yield from session.use(options, 'task_plan', {'title': 'Changed', 'outputs': ['c.md']})
            yield {'type': 'result', 'success': True, 'final_text': 'Done'}
        session = FakeSession(script)
        self.controller.session_factory_override = lambda _: session
        root = Path(self.tmp.name)
        scope = self.controller.workspace.create_scope([str(root)], str(root / 'output'))['scope_id']
        runtime = self.controller._ensure_runtime()
        runtime.run(run_id='run', text='Report', system_prompt='Fixture', history=[], character_id='one',
                    generation=1, scope_id=scope)
        plans = self.events('plan')
        self.assertEqual(len(plans), 1)
        self.assertEqual({k: v for k, v in plans[0].items() if k not in ('seq', 'at')}, {
            'run_id': 'run', 'conversation_id': runtime.conversation_id, 'revision': 1, 'title': 'Report',
            'steps': [{'text': 'a.md', 'status': 'pending'}, {'text': 'b.md', 'status': 'pending'}],
            'status': 'in_progress', 'source': 'task_plan', 'work_kind': 'foreground', 'generation': 1})
        self.assertEqual([r[2] for r in session.responses], [
            {'task_id': 'character-run', 'outputs': ['a.md', 'b.md'], 'status': 'running'},
            {'error': {'code': 'invalid_task_plan'}}, {'error': {'code': 'goal_revision_required'}}])
        checkpoint = self.controller.store.load_checkpoint(run_id='run')
        self.assertEqual(checkpoint['planned_outputs'], ['a.md', 'b.md'])
        self.assertEqual(self.controller.store.items('run')[0]['summary'], 'a.md\nb.md')

    def test_redacted_plan_summary_stays_empty_after_later_revision(self):
        def frames():
            yield {'type': 'plan', 'title': None, 'steps': [{'text': 'Private', 'status': 'pending'}], 'source': 'codex'}
            self.controller.store.redact_items(['run'])
            yield {'type': 'plan', 'title': None, 'steps': [{'text': 'Private', 'status': 'completed'}], 'source': 'codex'}
            yield {'type': 'result', 'success': True, 'final_text': 'Done'}
        self.frames = frames()
        self.deliver()
        rows = self.controller.store.items('run')
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]['summary'], rows[0]['text'], rows[0]['status']), (None, '', 'completed'))
        self.assertEqual([p['revision'] for p in self.events('plan')], [1, 2])


if __name__ == '__main__': unittest.main()

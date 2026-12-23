"""Live item display and final-only speech/history through the product delivery path."""
import json
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from brain.egress import EgressPolicy
from brain.provider import Mouth
from character_agent.routes.http import route
from character_agent.integration import CharacterAgentController
from personal.history import PAGE_MAX, History
from personal.memory import Memory
from daemon.agentd_server import AgentdServer
from api.handler import Handler
from infra.store import open_store
from sessions.tasks import TaskLedger
from support import enable_plugins, dev_character, model_services, wait_for
from test_character_agent_runtime import FakeSession
from test_run_items import item
import test_server


def history_rows(history):
    """Every history row as stored, oldest first."""
    return history.page(limit=PAGE_MAX, model=True)[0][::-1]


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
        model_services(s, root, self.db, lock)
        s.mouth = Mouth(**dev_character())
        s.speech = test_server.FakeRelay()
        self.frames = []
        self.controller = s.character_agent = CharacterAgentController(s, root, session_factory=self.factory)
        self.addCleanup(self.controller.workspace.close)
        self.addCleanup(self.controller.store.close)
        self.addCleanup(self.controller.close)
        self.controller.engine.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {'runtimes': [], 'scanned_at': 0})
        self.controller.configure({'backend': 'pi', 'runtime_source': 'bundled'})

    def stop_server(self):
        self.server._stopped.set()
        self.server._ticker.join(2)

    def factory(self, definitions):
        return FakeSession(lambda *args: iter(self.frames))

    def deliver(self, remember=True, run='run'):
        s = self.server
        cancel = threading.Event()
        trace = s._open_trace(run, s.turn_generation, 'text', 'Question', remember=remember)
        trace['conversation_id'] = s._active_conversation()
        s._run_character_line(run, 'Question', cancel, s.turn_generation, trace=trace, remember=remember)

    def events(self, kind):
        return [e['data'] for e in self.server.feed.since(0) if e['event'] == kind]

    def held_answer(self, first, rest, final_text, remember=True, **started):
        """Delivers a run whose final answer sends first, then waits for the returned release before rest."""
        blocked, release = threading.Event(), threading.Event()
        fields = {'item_id': 'answer', 'kind': 'assistant_text', 'phase': 'final'}
        def frames():
            yield {'type': 'item', **fields, 'status': 'started', **started}
            yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': first}
            blocked.set()
            release.wait(5)
            for part in rest:
                yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': part}
            yield {'type': 'item', **fields, 'status': 'completed'}
            yield {'type': 'result', 'success': True, 'text': final_text}
        self.frames = frames()
        worker = threading.Thread(target=self.deliver, args=(remember,), daemon=True)
        worker.start()
        self.addCleanup(worker.join, 5)
        self.addCleanup(release.set)
        self.assertTrue(blocked.wait(2))
        return release, worker

    def delete_fact(self, fact):
        replies = []
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.json = lambda status, data: replies.append((status, data))
        handler.path = '/memory/facts/' + fact + '?expected_version=1&cascade='
        handler.route_match = SimpleNamespace(group=lambda _: fact)
        handler._memory_delete()
        self.assertEqual(replies.pop(), (200, {'deleted': True}))
        return handler, replies

    def test_first_answer_delta_reaches_line_and_speech_before_the_run_ends(self):
        release, worker = self.held_answer('我先说第一句。', ['然后再说第二句。'], '我先说第一句。然后再说第二句。')
        lines = wait_for(lambda: self.events('line'))
        self.assertEqual([e['text_delta'] for e in lines], ['我先说第一句。'])
        self.assertTrue(lines[0]['speak'])
        self.assertFalse(lines[0]['final'])
        spoken = lambda: [c for c in self.server.speech.calls if c[0] == 'speak']
        self.assertEqual(wait_for(spoken), [('speak', 'run', '我先说第一句。')])
        release.set()
        worker.join(5)
        self.assertFalse(worker.is_alive())
        lines = self.events('line')
        self.assertEqual(''.join(e['text_delta'] for e in lines), '我先说第一句。然后再说第二句。')
        self.assertEqual(lines[-1]['final_item_id'], 'answer')
        self.assertIsNone(lines[-1]['error'])
        self.assertEqual(spoken(), [('speak', 'run', '我先说第一句。'), ('speak', 'run', '然后再说第二句。')])
        self.assertEqual([turn[1]['content'] for _, turn in self.server.window()], ['我先说第一句。然后再说第二句。'])
        self.assertEqual(history_rows(self.server.history)[0]['reply'], '我先说第一句。然后再说第二句。')

    def test_the_engine_page_hears_when_a_turn_starts_and_ends_however_it_ends(self):
        answer = {'type': 'result', 'success': True, 'text': 'Done'}
        for name, frames in (('answered', [answer]), ('failed', [{'type': 'result', 'success': False, 'error': 'model_error'}]),
                             ('asked', [{'type': 'waiting_user'}])):
            with self.subTest(name):
                self.frames = [{'type': 'ready', 'model': 'fixture'}, {'type': 'text_delta', 'text': 'Done'}, *frames]
                busy = []
                self.server.runtime_notice = SimpleNamespace(poke=lambda: busy.append(self.controller.busy()))
                self.deliver(run=name)
                self.assertEqual(busy, [True, False])

    def test_temporary_interrupted_run_publishes_items_without_persisting_edges_or_flush(self):
        release, worker = self.held_answer('Private', [], 'Private', remember=False)
        self.controller.runtime.cancel('client_cancel', interrupted=True)
        release.set()
        worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual(self.controller.store.get('run')['state'], 'interrupted')
        self.assertEqual(''.join(e.get('text_delta', '') for e in self.events('agent_item')), 'Private')
        self.assertEqual(self.controller.store.items('run'), [])

    def test_fact_deletion_redacts_completed_run_items_and_items_route(self):
        fact = self.server.memory.add('Private preference', 'asserted_by_user', kind='preference')
        fields = {'item_id': 'answer', 'kind': 'assistant_text', 'phase': 'final'}
        self.frames = [{'type': 'item', **fields, 'status': 'started'},
                       {'type': 'text_delta', **fields, 'status': 'delta', 'text': 'Private answer'},
                       {'type': 'item', **fields, 'status': 'completed'},
                       {'type': 'result', 'success': True, 'text': 'Private answer'}]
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
        handler, replies = self.delete_fact(fact)
        for run in ('run', 'older'):
            self.assertEqual(store.items(run), [{**row, 'text': '', 'summary': None} for row in before[run]])
        self.assertEqual(store.items('other'), before['other'])
        handler._auth = lambda _: True
        self.assertTrue(route(handler, 'GET', '/agent/runs/run/items'))
        self.assertEqual(replies[-1][0], 200)
        self.assertNotIn('Private', json.dumps(replies[-1][1]))

    def test_fact_deletion_during_run_prevents_final_flush_restoring_item_content(self):
        fact = self.server.memory.add('Private preference', 'asserted_by_user', kind='preference')
        release, worker = self.held_answer('Private answer', [], 'Private answer', summary='Private summary')
        self.assertEqual(self.controller.store.get('run')['dependencies'], [])
        self.delete_fact(fact)
        release.set()
        worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual(self.controller.store.get('run')['state'], 'completed')
        [row] = self.controller.store.items('run')
        self.assertEqual((row['kind'], row['status'], row['seq']), ('assistant_text', 'completed', 1))
        self.assertEqual((row['text'], row['summary']), ('', None))

    def test_redacted_plan_summary_stays_empty_after_later_revision(self):
        def frames():
            yield {'type': 'plan', 'title': None, 'steps': [{'text': 'Private', 'status': 'pending'}], 'source': 'codex'}
            self.controller.store.redact_items(['run'])
            yield {'type': 'plan', 'title': None, 'steps': [{'text': 'Private', 'status': 'completed'}], 'source': 'codex'}
            yield {'type': 'result', 'success': True, 'text': 'Done'}
        self.frames = frames()
        self.deliver()
        rows = self.controller.store.items('run')
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]['summary'], rows[0]['text'], rows[0]['status']), (None, '', 'completed'))
        self.assertEqual([p['revision'] for p in self.events('plan')], [1, 2])


if __name__ == '__main__': unittest.main()

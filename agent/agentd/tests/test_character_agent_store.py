"""Durable run lifecycle tests using isolated SQLite files."""
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402,F401  (builds the dev library's package files)
from character_agent.services.store import RunStore
from tool_gateway.ledger import EffectLedger


class RunStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'runs.sqlite'
        self.store = RunStore(self.path)

    def tearDown(self):
        self.store.close()

    def begin(self, ident='run'):
        self.store.begin(ident, 'conversation', 'character', 7, 'scope')

    @unittest.skipIf(sys.platform == "win32", "POSIX mode bits, uid or FIFO; on Windows the state directory's DACL protects these files")
    def test_roundtrip_preserves_product_identity_without_prompt_text(self):
        self.begin(); self.store.finish('run', 'completed', task_id='task', sdk_session_id='sdk',
                                       dependencies=[{'source': 'memory', 'id': 'fact', 'version': 2}], result={'ok': True})
        row = self.store.get('run')
        self.assertEqual(row['conversation_id'], 'conversation'); self.assertEqual(row['character_id'], 'character')
        self.assertEqual(row['generation'], 7); self.assertEqual(row['result'], {'ok': True})
        self.assertEqual(row['dependencies'][0]['version'], 2)
        self.assertNotIn('prompt', row); self.assertIsNotNone(row['ended_at'])
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    def test_state_since_is_when_the_run_entered_its_state(self):
        self.begin('live'); self.begin('waiting')
        self.store.finish('waiting', 'waiting_user')
        live, waiting = self.store.get('live'), self.store.get('waiting')
        self.assertEqual(live['state_since'], live['started_at'])
        self.assertEqual(waiting['state_since'], waiting['ended_at'])
        self.assertEqual({row['run_id']: row['state_since'] for row in self.store.list()},
                         {'waiting': waiting['ended_at'], 'live': live['started_at']})

    def test_restart_marks_only_live_runs_interrupted(self):
        self.begin('active'); self.begin('done'); self.store.finish('done', 'completed')
        self.store.close(); self.store = RunStore(self.path)
        self.assertEqual(self.store.get('active')['state'], 'interrupted')
        self.assertEqual(self.store.get('done')['state'], 'completed')

    def test_event_sequence_is_unique_under_concurrent_producers(self):
        self.begin(); values = []
        def record(n): values.append(self.store.event('run', 'tool_started', {'tool': 'knowledge_search', 'tool_call_id': f'call-{n}'}))
        threads = [threading.Thread(target=record, args=(n,)) for n in range(20)]
        for t in threads: t.start()
        for t in threads: t.join(2)
        self.assertEqual(sorted(values), list(range(1, 21)))
        self.assertEqual(self.store.db.execute('SELECT COUNT(*) FROM character_run_events').fetchone()[0], 20)

    def test_forget_removes_runs_and_event_payloads(self):
        self.begin(); self.store.event('run', 'running', {'backend': 'test', 'model': 'test'})
        self.store.forget()
        self.assertEqual(self.store.list(), []); self.assertIsNone(self.store.get('run'))
        self.assertEqual(self.store.db.execute('SELECT COUNT(*) FROM character_run_events').fetchone()[0], 0)

    def expire(self, retention):
        """semantic-old ended 8 days ago, semantic-recent yesterday; live has run for 9 days. Each has an event,
        a checkpoint, an effect and a question. Then the hourly expiry runs once."""
        self.store.close()
        self.store = RunStore(self.path, retention=retention)
        now = time.time()
        for ident, ended in (('semantic-old', now - 8 * 86400), ('semantic-recent', now - 86400), ('live', None)):
            self.begin(ident)
            self.store.event(ident, 'running', {'work_kind': 'semantic'})
            self.store.checkpoint(ident, ident, {'task_id': ident})
            EffectLedger(self.store).prepare(ident, ident, 'tool', 'hash')
            self.store.db.execute("INSERT INTO character_interactions(request_id,run_id,kind,state,revision,created_at,"
                                  "expires_at) VALUES(?,?,'question','answered',1,?,?)", ('q-' + ident, ident, now, now))
            if ended is not None:
                self.store.finish(ident, 'completed', task_id=ident)
                self.store.db.execute('UPDATE character_runs SET started_at=?,ended_at=? WHERE run_id=?', (ended - 60, ended, ident))
            else:
                self.store.db.execute('UPDATE character_runs SET started_at=? WHERE run_id=?', (now - 9 * 86400, ident))
        self.store.db.commit()
        self.store._item_expiry.cancel()
        self.store._expire_items()

    def kept(self):
        return {table: {row[0] for row in self.store.db.execute(f'SELECT DISTINCT run_id FROM {table}')}
                for table in ('character_runs', 'character_run_events', 'character_effects', 'character_checkpoints',
                              'character_interactions')}

    def test_ended_runs_older_than_the_history_retention_go_with_their_records(self):
        self.expire(lambda: 7 * 86400)
        self.assertEqual(self.kept(), dict.fromkeys(self.kept(), {'semantic-recent', 'live'}))

    def test_keeping_all_history_keeps_every_run(self):
        self.expire(lambda: None)
        self.assertEqual(self.kept(), dict.fromkeys(self.kept(), {'semantic-old', 'semantic-recent', 'live'}))

    def test_forget_conversation_removes_background_runs_and_questions_only_for_it(self):
        from character_agent.services.interactions import InteractionService
        service = InteractionService(self.store, wait_seconds=0)
        self.begin('foreground'); self.begin('background')
        self.store.begin('other', 'other-conversation', 'character', 0)
        for ident in ('background', 'other'):
            self.store.event(ident, 'running', {'backend': 'test'})
            self.store.checkpoint(ident, ident, {'task_id': ident, 'goal': 'private-text'})
            EffectLedger(self.store).prepare(ident, ident, 'tool', 'hash')
            with self.assertRaisesRegex(ValueError, 'interaction_pending'):
                service.ask(ident, [{'id': 'q', 'question': 'private-text'}], valid=lambda: True, character_id='character')
        self.store.forget_runs((), conversation_id='conversation')
        self.assertIsNone(self.store.get('foreground')); self.assertIsNone(self.store.get('background'))
        self.assertIsNone(self.store.load_checkpoint(run_id='background'))
        self.assertEqual(EffectLedger(self.store).effects('background'), [])
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM character_run_events WHERE run_id='background'").fetchone()[0], 0)
        self.assertEqual([row['run_id'] for row in service.list()], ['other'])
        self.assertIsNotNone(self.store.get('other'))
        from character_agent.services.jobs import JobStore
        from personal.history import History
        from personal.memory import Memory
        from infra.store import open_store
        from personal import conversation_deletion
        db = open_store(Path(self.tmp.name) / 'domain.sqlite')
        try:
            history = History(db)
            conversations = history.conversations
            conversation = conversations.get(conversations.active)
            jobs = JobStore(Memory(db))
            job = jobs.submit('private-job', {'user_request': 'private-request'}, conversation_id=conversation['id'])
            jobs.claim()
            self.store.begin(job['run_id'], conversation['id'], 'character', 0)
            with self.assertRaisesRegex(ValueError, 'interaction_pending'):
                service.ask(job['run_id'], [{'id': 'q', 'question': 'private-question'}], valid=lambda: True, character_id='character')
            # Match the controller's question callback: this worker is suspended, not still executing.
            self.store.finish(job['run_id'], 'waiting_user')
            jobs.settle(job['job_id'], 'waiting_user')
            ident = conversation['id']
            intent, _ = conversations.begin_delete(ident, {'expected_version': conversation['revision']}, runs=self.store)
            conversation_deletion.finish(db, conversations.lock, ident, intent, self.store)
            self.assertIsNone(jobs.get(job['job_id']))
            self.assertIsNone(self.store.get(job['run_id']))
            self.assertEqual([row['run_id'] for row in service.list()], ['other'])
            for table in ('personal_job_events', 'personal_job_leases'):
                self.assertEqual(db.execute('SELECT COUNT(*) FROM ' + table).fetchone()[0], 0)
        finally:
            db.close()

    def test_deletion_fences_last_until_the_restart_that_interrupts_their_runs(self):
        from personal.history import History
        from infra.store import open_store
        from personal import conversation_deletion
        db = open_store(Path(self.tmp.name) / 'domain.sqlite')
        self.addCleanup(db.close)
        conversations = History(db).conversations
        self.store.close(); self.store = RunStore(self.path, accepts_run=conversations.accepts_run)
        deleted = []
        for n in range(3):
            conversation = conversations.create('topic', 'character')
            self.store.begin(f'run-{n}', conversation['id'], 'character', 0)
            intent, _ = conversations.begin_delete(conversation['id'], {'expected_version': conversation['revision']}, runs=self.store)
            conversation_deletion.finish(db, conversations.lock, conversation['id'], intent, self.store)
            deleted.append(conversation['id'])
        for ident in deleted:
            with self.assertRaisesRegex(ValueError, 'conversation_not_active'):
                self.store.begin('late-' + ident, ident, 'character', 0)
        self.store.close(); self.store = RunStore(self.path, accepts_run=conversations.accepts_run)
        conversation_deletion.recover(db, conversations.lock, None, runs=self.store)
        self.assertEqual(db.execute('SELECT COUNT(*) FROM conversation_settings WHERE key GLOB ?',
                                    (conversation_deletion.DONE + '*',)).fetchone()[0], 0)

    def test_late_finish_does_not_resurrect_forgotten_run(self):
        self.begin(); self.store.forget()
        self.store.finish('run', 'completed', result={'ok': True})
        self.assertIsNone(self.store.get('run'))

    def test_terminal_state_cannot_be_overwritten_by_late_completion(self):
        self.begin(); self.store.finish('run', 'cancelled', result={'reason': 'user_cancelled'})
        try: self.store.finish('run', 'completed', result={'ok': True})
        except ValueError: pass
        self.assertEqual(self.store.get('run')['state'], 'cancelled')
        self.assertEqual(self.store.get('run')['result'], {'reason': 'user_cancelled'})

    def test_invalid_state_is_rejected_without_changing_live_record(self):
        self.begin()
        with self.assertRaises(ValueError): self.store.finish('run', 'invented-state')
        self.assertEqual(self.store.get('run')['state'], 'running')

    def test_raw_text_metadata_is_rejected_at_persistence_boundary(self):
        self.begin()
        with self.assertRaises(ValueError): self.store.event('run', 'running', {'text': 'synthetic-secret'})
        rows = self.store.db.execute('SELECT metadata FROM character_run_events').fetchall()
        self.assertNotIn('synthetic-secret', json.dumps([r[0] for r in rows]))

    def test_checkpoint_binds_task_before_terminal_result_and_rejects_rebinding(self):
        self.begin()
        self.assertTrue(self.store.checkpoint('run', 'task-a', {'task_id': 'task-a', 'goal': 'Original'}))
        self.assertEqual(self.store.get('run')['task_id'], 'task-a')
        with self.assertRaisesRegex(ValueError, 'checkpoint_task_conflict'):
            self.store.checkpoint('run', 'task-b', {'task_id': 'task-b', 'goal': 'Changed'})
        self.assertEqual(self.store.load_checkpoint(run_id='run')['goal'], 'Original')
        with self.assertRaisesRegex(ValueError, 'invalid_checkpoint'):
            self.store.checkpoint('run', 'task-a', {'task_id': 'task-b'})
        self.store.forget()
        self.assertFalse(self.store.checkpoint('run', 'task-a', {'task_id': 'task-a', 'goal': 'late'}))
        self.assertIsNone(self.store.load_checkpoint(task_id='task-a'))

    def test_a_task_resumes_from_its_later_run_when_both_checkpoints_share_a_clock_tick(self):
        # Windows' clock can give two checkpoints written in quick succession the same time.
        from unittest.mock import patch
        with patch('character_agent.services.store.time.time', return_value=1000.0):
            for run in ('run-1', 'run-2'):
                self.begin(run)
                self.store.checkpoint(run, 'task', {'task_id': 'task', 'goal': run})
        self.assertEqual(self.store.load_checkpoint(task_id='task')['run_id'], 'run-2')

    def plan(self, steps=None, status='in_progress'):
        value = {'run_id': 'run', 'item_id': 'run:plan', 'seq': 1, 'kind': 'plan', 'status': status,
                 'summary': 'Read', 'text': ''}
        if steps is not None:
            value['steps'] = steps
        self.store.item(value)

    def test_plan_steps_roundtrip_and_survive_upsert_without_steps(self):
        self.begin()
        steps = [{'text': 'Read', 'status': 'completed'}, {'text': 'Write', 'status': 'in_progress'}]
        self.plan(steps)
        self.assertEqual(self.store.items('run')[0]['steps'], steps)
        self.plan(status='completed')
        row = self.store.items('run')[0]
        self.assertEqual((row['steps'], row['status']), (steps, 'completed'))

    def test_item_without_steps_reads_none_and_redaction_clears_steps(self):
        self.begin()
        self.store.item({'run_id': 'run', 'item_id': 'answer', 'seq': 2, 'kind': 'assistant_text',
                         'status': 'completed', 'text': 'Hi'})
        self.plan([{'text': 'Read', 'status': 'pending'}])
        self.assertIsNone(next(r for r in self.store.items('run') if r['item_id'] == 'answer')['steps'])
        self.store.redact_items(['run'])
        self.assertEqual([r['steps'] for r in self.store.items('run')], [None, None])


if __name__ == '__main__': unittest.main()

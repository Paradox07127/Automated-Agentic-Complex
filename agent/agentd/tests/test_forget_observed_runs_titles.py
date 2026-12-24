"""Clearing what was seen, with the character agent on or off, leaves no copy of the words in her work memory, the rows an
earlier version kept of it, the job rows, or a run that went on from one by its checkpoint, and leaves the others alone."""
import json
from support import old_delivery
import test_character_agent_integration as base


class LifecycleForgetTests(base.IntegrationFixture):
    def test_ai_off_clearing_observations_leaves_no_title_card_delivery_or_continuation(self):
        def forget():
            # The daemon's state directory, which holds the ledger the agent left.
            controller, self.server.character_agent, self.server.state_dir = self.server.character_agent, None, self.controller.state_dir
            try:
                self.server.forget_observed_runs(0, 'context_changed')
            finally:
                self.server.character_agent, self.server.state_dir = controller, None
        self.leaves_nothing_of_what_was_seen(forget)

    def test_ai_on_clearing_observations_leaves_no_title_card_delivery_or_continuation(self):
        self.leaves_nothing_of_what_was_seen(lambda: self.server._context_changed('activity', since=0))

    def leaves_nothing_of_what_was_seen(self, forget):
        store, active = self.controller.store, self.server.history.conversations.active
        seen = [{'source': 'observations'}]
        def task(task_id, title):
            self.server.tasks.create(task_id, 'character', str(self.root), title, 'workspace_write')
            for state in ('approved', 'running', 'succeeded'): self.server.tasks.transition(task_id, state)
        def run(ident, task_id, dependencies=(), source=None):
            store.begin(ident, active, self.server.character, 0, delivery_eligible=True)
            store.item({'run_id': ident, 'item_id': 'said', 'seq': 1, 'kind': 'assistant_text', 'status': 'completed',
                        'summary': 'SAID ' + ident, 'text': 'SAID ' + ident})
            if source or not dependencies: store.checkpoint(ident, task_id, {'source_run_id': source})
            store.finish(ident, 'completed', task_id=task_id, dependencies=dependencies)
            old_delivery(self.db, ident, 'task:' + task_id, self.server.tasks.get(task_id)['title'],
                         'SUMMARY ' + ident if ident == 'r-kept' else 'PRIVATE SUMMARY ' + ident)
        task('t-seen', 'PRIVATE SEEN TITLE')
        run('r-seen', 't-seen', seen)
        task('t-went-on', 'PRIVATE WENT ON TITLE')
        run('r-went-on', 't-went-on', source='r-seen')
        task('t-kept', 'Visible kept')
        run('r-kept', 't-kept')
        job = self.controller.jobs.store.submit('PRIVATE JOB TITLE', {'user_request': 'PRIVATE ASK', 'instruction': 'PRIVATE ORDER',
            'source_run_id': 'r-seen', 'character_id': self.server.character}, conversation_id=active, source_turn_id='r-seen')
        self.controller.jobs.store.settle(job['job_id'], 'succeeded', {'reply': 'PRIVATE REPLY'}, from_states=('queued',))
        work = self.server.worklog
        for date, task_id, title in (('2026-11-03', 't-seen', 'PRIVATE SEEN TITLE'), ('2026-11-04', 't-kept', 'Visible kept')):
            work.put_day('day', date, {'headline': title, 'body': {}, 'inject': title, 'partial': False,
                                       'sources': ['task-role-' + task_id], 'requires': []})
        forget()
        db = self.server.memory.db
        texts = {'work memory': json.dumps(work.days(), ensure_ascii=False),
                 'deliveries': json.dumps(db.execute('SELECT title,payload FROM personal_deliveries').fetchall(), ensure_ascii=False),
                 'jobs': json.dumps(db.execute('SELECT title,result,payload FROM personal_jobs').fetchall(), ensure_ascii=False),
                 'task titles': json.dumps(db.execute('SELECT title FROM tasks').fetchall(), ensure_ascii=False),
                 'went-on items': ''.join(i['text'] for i in store.items('r-went-on')).replace('SAID', 'PRIVATE')}
        for reader, text in texts.items():
            with self.subTest(reader=reader):
                self.assertNotIn('PRIVATE', text)
        self.assertIn('Visible kept', texts['work memory'])
        self.assertIn('Visible kept', texts['deliveries'])
        self.assertIn('SUMMARY r-kept', texts['deliveries'])
        self.assertEqual(''.join(i['text'] for i in store.items('r-kept')), 'SAID r-kept')
        self.assertEqual([bool(store.load_checkpoint(run_id=ident)) for ident in ('r-went-on', 'r-kept')], [False, True])

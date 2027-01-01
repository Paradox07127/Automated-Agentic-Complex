"""Role execution, product interactions and C1 use the same bounded state view."""
import itertools
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.embodiment import failures, project
from character_agent.services.store import RunStore
from sessions.approvals import ApprovalBroker


class EmbodimentTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = RunStore(Path(self.tmp.name) / 'runs.sqlite')
        self.now = time.time()

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def test_a_failed_turn_tells_why_until_a_later_one_works(self):
        # Windows' clock stands for 15 ms: no two runs may end at one time.
        clock = mock.patch('time.time', side_effect=itertools.count(self.now, 0.01))
        clock.start()
        self.addCleanup(clock.stop)
        def turn(run_id, state, result=None, purpose='conversation'):
            self.store.begin(run_id, 'conversation', 'aster', 7, purpose=purpose)
            self.store.finish(run_id, state, result=result)
        told = lambda: [(row['run_id'], row['code'], row['error']) for row in failures(self.store, 'aster', self.now - 60)]  # noqa: E731
        turn('job', 'failed', {'error': 'agent_run_failed', 'failure': {'code': 'network', 'detail': 'socket closed'}}, 'background_job')
        turn('chat', 'failed', {'error': 'agent_run_failed', 'failure': {'code': 'quota_exhausted'}})
        turn('stopped', 'cancelled')
        self.assertEqual(told(), [('chat', 'quota_exhausted', 'agent_run_failed'), ('job', 'network', 'agent_run_failed')])
        self.store.begin('long', 'conversation', 'aster', 7, purpose='conversation')
        turn('next', 'completed')
        self.assertEqual(told(), [('job', 'network', 'agent_run_failed')])
        self.store.finish('long', 'failed', result={'error': 'run_timeout'})  # it began before the one that worked
        self.assertEqual(told(), [('long', None, 'run_timeout'), ('job', 'network', 'agent_run_failed')])
        self.assertEqual(failures(self.store, 'aster', time.time() + 1), [])

    def test_a_background_run_tells_the_tool_it_uses(self):
        self.store.begin('job', 'conversation', 'aster', 7, purpose='background_job')
        self.store.event('job', 'running', {'backend': 'codex', 'work_kind': 'background'})
        self.store.event('job', 'tool_started', {'tool': 'web_search', 'tool_call_id': 't1'})
        self.assertEqual(project(self.store, 'aster', [], self.now)['background'], [{'run_id': 'job', 'tool_name': 'web_search'}])

    def test_runs_that_wait_for_an_answer_hide_none_that_works(self):
        for run_id in ('works', *(f'waits-{n}' for n in range(32))):
            self.store.begin(run_id, 'conversation', 'aster', 7, purpose='background_job')
            self.store.event(run_id, 'running', {'backend': 'codex', 'work_kind': 'background'})
            if run_id != 'works': self.store.finish(run_id, 'waiting_user')
        self.assertEqual((project(self.store, 'aster', [], self.now) or {}).get('run_id'), 'works')

    def test_a_call_allowed_beside_a_finished_turn_leaves_how_it_ended(self):
        self.store.begin('chat', 'conversation', 'aster', 7, purpose='conversation')
        self.store.event('chat', 'running', {'backend': 'claude'})
        self.store.finish('chat', 'completed')
        self.store.event('chat', 'completed', {'outcome': 'answered'})
        self.store.event('chat', 'approval_decided', {'tool': 'Bash', 'decision': 'allow', 'by': 'setting'})
        self.assertEqual(project(self.store, 'aster', [], time.time())['state'], 'done')

    def test_an_approval_card_names_its_tool_but_not_its_command(self):
        self.store.begin('work', 'conversation', 'aster', 7)
        self.store.event('work', 'running', {'backend': 'codex'})
        broker = ApprovalBroker()
        broker.open('claude', 'work', 'Bash', tool_summary='rm -rf build', work={'run_id': 'work', 'conversation_id': 'conversation',
                    'character_id': 'aster', 'job_id': None, 'agent': 'Claude Code'})
        value = project(self.store, 'aster', broker.pending(), self.now)
        self.assertEqual((value['state'], value['tool_name']), ('awaiting_approval', 'Bash'))
        self.assertNotIn('rm -rf', json.dumps(value))
        self.assertEqual(project(self.store, 'aster', [], self.now)['state'], 'thinking')

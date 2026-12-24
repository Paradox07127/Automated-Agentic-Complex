"""A run that waits for an answer inside a task outlives the plug-in: with tasks off, deleting what it read still reaches it."""
import unittest
from unittest.mock import patch

from test_character_agent_integration import IntegrationFixture

from character_agent.integration import CharacterAgentController
from infra import plugins


class TasksOffTests(IntegrationFixture):
    def test_a_run_that_waits_ends_when_the_memory_it_read_is_deleted(self):
        server, run_id = self.server, 'run-waiting'
        fact = server.memory.add('合成的秘密事实', 'asserted_by_user')
        row = next(f for f in server.memory.active() if f['fact_id'] == fact)
        read = [{'source': 'memory', 'id': fact, 'version': row['version']}]
        store = self.controller.store
        store.begin(run_id, server.history.conversations.active, server.character, server.turn_generation, None, delivery_eligible=True)
        task = 'character-' + run_id
        server.tasks.create(task, 'character', str(self.root), '整理', 'workspace_write')
        for state in ('approved', 'running', 'waiting_user'):
            server.tasks.transition(task, state)
        store.finish(run_id, 'waiting_user', task_id=task, dependencies=read)
        self.controller.close()
        with patch.dict(plugins.resolved, tasks=False):
            self.controller = server.character_agent = CharacterAgentController(server, self.root, session_factory=self.factory)
        status = self.request('DELETE', f"/memory/facts/{fact}?expected_version={row['version']}")[0]
        self.assertEqual(status, 200)
        self.assertEqual(self.controller.store.get(run_id)['state'], 'cancelled')
        self.assertEqual(server.tasks.get(task)['title'], '整理')


if __name__ == '__main__':
    unittest.main()

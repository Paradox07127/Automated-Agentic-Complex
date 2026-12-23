"""A schedule whose time came while 派发任务与定时任务 was off is skipped when the feature comes back, not run late."""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.integration import CharacterAgentController  # noqa: E402
from infra import plugins  # noqa: E402
import test_character_agent_integration as integration  # noqa: E402

DAILY = {'kind': 'daily', 'at': '18:30', 'weekdays': [1, 2, 3, 4, 5, 6, 7]}


class FeatureOffScheduleTests(integration.IntegrationFixture):
    def setUp(self):
        super().setUp()
        self.server._stopped.set(); self.server._ticker.join(2)  # the ticker's due() would take the run the test reads

    def restart(self, on):
        self.controller.close()
        with patch.dict(plugins.switches, {'personal_agent': on}), patch.dict(plugins.resolved, {'personal_agent': on}):
            self.controller = self.server.character_agent = CharacterAgentController(
                self.server, self.root, session_factory=self.factory)

    def test_a_time_that_came_while_the_feature_was_off_is_skipped_and_the_next_runs(self):
        now = [1797980000.0]
        self.server.clock = lambda: now[0]
        store = self.server.schedules_store()
        item = store.add('日报', '总结', DAILY, enabled=True)
        self.restart(False)
        now[0] = item['next_run_at'] + 3600  # an hour after its time, the feature is turned back on
        self.restart(True)
        self.assertEqual(store.due(), [])
        saved = store.get(item['schedule_id'])
        self.assertGreater(saved['next_run_at'], now[0])
        self.assertIsNone(saved['last_run_at'])
        now[0] = saved['next_run_at']
        self.assertEqual(len(store.due()), 1)
        # Off once is not off for good: a later time missed with the app closed runs late as before.
        now[0] = store.get(item['schedule_id'])['next_run_at'] + 3600
        self.restart(True)
        self.assertEqual(len(store.due()), 1)

    def test_with_the_feature_on_throughout_a_time_missed_by_a_restart_runs_late(self):
        now = [1797980000.0]
        self.server.clock = lambda: now[0]
        store = self.server.schedules_store()
        item = store.add('日报', '总结', DAILY, enabled=True)
        now[0] = item['next_run_at'] + 3600
        self.restart(True)
        self.assertEqual(len(store.due()), 1)


if __name__ == '__main__':
    unittest.main()

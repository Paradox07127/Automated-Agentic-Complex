"""A chat turn that asks for a reminder: whether the reminder comes due on the desktop."""
from datetime import datetime, timezone
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.integration import CharacterAgentController  # noqa: E402
from infra import plugins  # noqa: E402
from personal.commitments import Commitments  # noqa: E402
import test_character_agent_integration as integration  # noqa: E402  (as a module, so its tests are not collected again here)
from test_character_agent_runtime import chat  # noqa: E402


class ReminderTurnTests(integration.IntegrationFixture):
    def setUp(self):
        super().setUp()
        self.now = datetime.now(timezone.utc).timestamp()
        self.server.commitments = Commitments(self.db, lock=self.server.memory.lock, clock=lambda: self.now)
        self.results = []

        def script(session, prompt, options):
            due = datetime.fromtimestamp(self.now + 120, timezone.utc).isoformat()
            self.results.append(options['tool_handler']('reminder_create', {'text': '喝水', 'due_at': due}))
            yield from chat(session, prompt, options)
        self.script = script

    def restart_controller(self):
        self.controller.close()
        self.controller = self.server.character_agent = CharacterAgentController(
            self.server, self.root, session_factory=self.factory)
        self.controller.configure({'backend': 'pi', 'runtime_source': 'bundled'})

    def test_a_reminder_asked_for_in_chat_is_saved_and_comes_due_with_tasks_and_schedules_on_or_off(self):
        for on in (False, True):
            with self.subTest(personal_agent=on), patch.dict(plugins.resolved, {'personal_agent': on}):
                self.restart_controller()
                self.line('2分钟后提醒我喝水')
                self.assertTrue(self.results[-1].get('saved'), self.results[-1])
                [armed] = self.server.commitments.list(('armed',))
                self.now += 120
                self.server._commitments_due()
                [due] = [i['data'] for i in self.server.feed.since(0) if i['event'] == 'announce'
                         and i['data']['kind'] == 'reminder_due' and i['data']['origin'] == armed['id']]
                self.assertIn('喝水', due['headline'])
                self.assertNotIn('silent', due)


if __name__ == '__main__':
    unittest.main()

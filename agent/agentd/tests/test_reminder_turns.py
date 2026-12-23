"""A chat turn that asks for a reminder: what tools and words it gets, and whether the reminder comes due on the desktop."""
from datetime import datetime, timezone
from pathlib import Path
import re
import sys
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.integration import CharacterAgentController  # noqa: E402
from infra import plugins  # noqa: E402
from personal.commitments import Commitments  # noqa: E402
import test_character_agent_integration as integration  # noqa: E402  (as a module, so its tests are not collected again here)
from test_character_agent_runtime import chat  # noqa: E402

REMINDER_TOOLS = {'reminders_list', 'reminder_create', 'reminder_update'}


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
                self.assertLessEqual(REMINDER_TOOLS, {d['name'] for d in self.definitions[-1]})
                self.assertTrue(self.results[-1].get('saved'), self.results[-1])
                [armed] = self.server.commitments.list(('armed',))
                self.now += 120
                self.server._commitments_due()
                [due] = [i['data'] for i in self.server.feed.since(0) if i['event'] == 'announce'
                         and i['data']['kind'] == 'reminder_due' and i['data']['origin'] == armed['id']]
                self.assertIn('喝水', due['headline'])
                self.assertNotIn('silent', due)

    def test_a_side_reply_has_no_reminder_tool_and_is_told_it_cannot_set_one(self):
        trace = {'remember': True, 'reset': None, 'history': None}
        self.controller.prepare('side-reminder', '2分钟后提醒我喝水', threading.Event(), self.server.turn_generation,
                                'text', trace, side=True)
        self.assertEqual(REMINDER_TOOLS & {d['name'] for d in self.definitions[-1]}, set())
        self.assertEqual(self.results[-1], {'error': {'code': 'tool_not_available'}})
        self.assertEqual(self.server.commitments.list(), [])
        system = self.sessions[-1].calls[-1]['system_prompt']
        side = re.search(r'<side_session>.*</side_session>', system, re.S).group()
        self.assertIn('reminder asked for here is not set', side)


if __name__ == '__main__':
    unittest.main()

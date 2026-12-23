from pathlib import Path
import sys
import threading
import time
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import test_character_agent_integration as integration  # noqa: E402
from tool_gateway.computer_use import ComputerControlConfig  # noqa: E402

DESKTOP = ['desktop_status', 'desktop_observe', 'desktop_act', 'desktop_verify', 'desktop_cancel']
EMBODIED = ['avatar_face', 'avatar_facing_status', 'avatar_motions_list', 'avatar_motion', 'avatar_move', 'avatar_outfits_list', 'avatar_outfit']
ORCHESTRATION = ['reminders_list', 'reminder_create', 'reminder_update', 'dispatch_session', 'dispatch_status', 'schedule_propose', 'schedules_list', 'schedule_update', 'settings_read', 'settings_update', 'goals_list', 'goal_create', 'goal_update',
                 'background_start', 'background_status', 'background_cancel', 'task_continue',
                 'focus_start', 'focus_status', 'focus_stop']


class RegistryOfferTests(integration.IntegrationFixture):
    def test_side_and_background_turns_offer_no_acting_tool(self):
        self.server.computer_control = ComputerControlConfig('/absent.sock')  # offers the desktop family
        self.server.sessions = Mock(sessions={}, store=None)
        acting = {*DESKTOP, *EMBODIED, *ORCHESTRATION, 'memory_propose'}
        names = lambda: {d['name'] for d in self.definitions[-1]}
        scope = self.scope_id()
        self.line('整理资料', scope_id=scope)
        self.assertLessEqual({*DESKTOP, *EMBODIED, *ORCHESTRATION}, names())
        self.controller.prepare('side-1', 'hello', threading.Event(), self.server.turn_generation, 'text',
                                {'remember': True, 'reset': None, 'history': None}, side=True)
        self.assertEqual(acting & names(), set())
        job = self.controller.submit_job('核对', '核对资料', '只核对资料', scope)
        deadline = time.monotonic() + 3
        while self.controller.jobs.store.get(job['job_id'])['state'] in ('queued', 'running'):
            if time.monotonic() > deadline: self.fail('background job did not finish')
            time.sleep(.01)
        self.assertEqual(acting & names(), set())
        self.controller.jobs.close()


if __name__ == '__main__':
    unittest.main()

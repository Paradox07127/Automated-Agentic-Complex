import threading
import time
from unittest.mock import Mock, patch

from support import until
import test_character_agent_integration as integration
from tool_gateway.computer_use import ComputerControlConfig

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
        until(self, lambda: self.controller.jobs.store.get(job['job_id'])['state'] not in ('queued', 'running'), 3)
        self.assertEqual(acting & names(), set())
        self.controller.jobs.close()

    def test_a_turn_offers_the_screen_reading_tools_only_while_the_switches_let_the_screen_be_read(self):
        def offered():
            self.line('你好')
            return {d['name'] for d in self.definitions[-1] if d['name'].startswith(('observation_', 'knowledge_', 'lore_'))}
        plain, screen = {'knowledge_search', 'knowledge_read', 'lore_read'}, {'observation_changes', 'observation_image', 'observation_refresh'}
        permissions = dict.fromkeys(self.server.consent.snapshot()[0], False)
        with patch.object(self.server.consent, 'snapshot', lambda: (permissions, 1)):
            self.assertEqual(offered(), plain)
            permissions['window_text'] = True
            self.assertEqual(offered(), plain | screen)
            self.server.paused_until = time.time() + 3600
            self.assertEqual(offered(), plain | screen)

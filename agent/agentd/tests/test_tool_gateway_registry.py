from pathlib import Path
import sys
import threading
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.interactions import QuestionTurn  # noqa: E402
import test_character_agent_integration as integration  # noqa: E402

DESKTOP = ['desktop_status', 'desktop_observe', 'desktop_act', 'desktop_verify', 'desktop_cancel']
EMBODIED = ['avatar_face', 'avatar_facing_status', 'avatar_motions_list', 'avatar_motion', 'avatar_move', 'avatar_outfits_list', 'avatar_outfit']
ORCHESTRATION = ['reminders_list', 'reminder_create', 'reminder_update', 'dispatch_session', 'dispatch_status', 'schedule_propose', 'schedules_list', 'schedule_update', 'settings_read', 'settings_update', 'goals_list', 'goal_create', 'goal_update',
                 'background_start', 'background_status', 'background_cancel', 'task_continue',
                 'focus_start', 'focus_status', 'focus_stop']


class RegistryOfferTests(integration.IntegrationFixture):
    def desktop_on(self):
        """A desktop bridge, so the desktop family is offered."""
        self.server.computer_control = object()
        self.server.sessions = Mock(sessions={}, store=None)

    def prepare(self, line_id, source, *, side=False):
        trace = {'remember': True, 'reset': None, 'history': None}
        return self.controller.prepare(line_id, 'hello', threading.Event(), self.server.turn_generation, source, trace,
                                       side=side)

    def offered(self):
        """Tool names each kind of turn offers: actions (typing), embodied_only (a gift), read_only (a side turn)
        and background."""
        self.desktop_on()
        scope = self.scope_id()
        names = lambda: [d['name'] for d in self.definitions[-1]]
        result = {}
        self.line('整理资料', scope_id=scope); result['actions'] = names()
        self.prepare('gift-1', 'gift'); result['embodied_only'] = names()
        self.prepare('side-1', 'text', side=True); result['read_only'] = names()
        job = self.controller.submit_job('核对', '核对资料', '只核对资料', scope)
        deadline = time.monotonic() + 3
        while self.controller.jobs.store.get(job['job_id'])['state'] in ('queued', 'running'):
            if time.monotonic() > deadline: self.fail('background job did not finish')
            time.sleep(.01)
        result['background'] = names()
        self.controller.jobs.close()
        return result

    def test_side_and_background_turns_offer_no_acting_tool_and_every_offered_tool_is_registered(self):
        from tool_gateway.registry import BUILTIN
        offered = self.offered()
        acting = {*DESKTOP, *EMBODIED, *ORCHESTRATION, 'memory_propose'}
        for mode in ('read_only', 'background'):
            self.assertEqual(acting & set(offered[mode]), set(), mode)
        # a gift offers what typing does that its mode allows
        self.assertEqual(offered['embodied_only'], ['avatar_face', 'avatar_facing_status', 'avatar_motions_list',
                                                    'avatar_motion', 'avatar_move', 'avatar_outfits_list'])
        # her own lines draw on the turn's material only
        self.assertEqual([n for n in offered['embodied_only'] if BUILTIN[n].family == 'knowledge'], [])
        self.assertIn('lore_read', offered['actions'])
        self.assertLessEqual(set(DESKTOP) | set(EMBODIED) | set(ORCHESTRATION), set(offered['actions']))
        for mode, names in offered.items():
            with self.subTest(mode):
                self.assertEqual([n for n in names if n not in BUILTIN], [])

    def test_unregistered_definition_never_reaches_model(self):
        original = QuestionTurn.tool_definitions
        def with_rogue(turn):
            return [*original(turn), {'name': 'rogue_tool', 'description': 'unregistered', 'input_schema': {'type': 'object'}}]
        with patch.object(QuestionTurn, 'tool_definitions', with_rogue):
            self.line('整理资料', scope_id=self.scope_id())
        self.assertNotIn('rogue_tool', [d['name'] for definitions in self.definitions for d in definitions])
        self.assertIn('ask_user', [d['name'] for d in self.definitions[-1]])


class RegistryModeTests(unittest.TestCase):
    def test_offer_shows_only_its_modes_tools_and_refuses_names_outside_it(self):
        from tool_gateway.registry import BUILTIN, MODES, REGISTRY
        definitions = [{'name': name} for name in BUILTIN]
        for mode in MODES:
            with self.subTest(mode):
                offer = REGISTRY.offer(mode, definitions)
                self.assertEqual(offer.definitions, [d for d in definitions if mode in BUILTIN[d['name']].modes])
                self.assertEqual({name for name in BUILTIN if offer.refusal(name)},
                                 {name for name, spec in BUILTIN.items() if mode not in spec.modes})


if __name__ == '__main__':
    unittest.main()

import re
import time
from unittest.mock import Mock, patch

from support import until
from infra.schema import KEYWORDS
from character_agent.runtime import PersonalAgentRuntime
from daemon.line import Line
import test_character_agent_integration as integration
from tool_gateway.computer_use import ComputerControlConfig

DESKTOP = ['desktop_status', 'desktop_observe', 'desktop_act']
EMBODIED = ['avatar_face', 'avatar_move', 'avatar_outfits_list', 'avatar_outfit']
FOCUS = ['focus_start', 'focus_extend', 'focus_skip_break', 'focus_status', 'focus_stop']
ORCHESTRATION = ['timed', 'work_start', 'work_manage', *FOCUS, 'game_dailies', 'game_dailies_setup', 'card_table']


class RegistryOfferTests(integration.IntegrationFixture):
    def test_a_side_turn_offers_only_the_timed_list_focus_and_memory_and_a_background_turn_no_acting_tool(self):
        self.server.computer_control = ComputerControlConfig('/absent.sock')  # offers the desktop family
        self.server.sessions = Mock(sessions={}, store=None)
        acting = {*DESKTOP, *EMBODIED, *ORCHESTRATION, 'memory_propose'}
        names = lambda: {d['name'] for d in self.definitions[-1]}
        scope = self.scope_id()
        self.line('整理资料', scope_id=scope)
        self.assertLessEqual({*DESKTOP, *EMBODIED, *ORCHESTRATION}, names())
        self.controller.prepare('side-1', 'hello', Line(self.server), self.server.turn_generation, 'text',
                                {'remember': True, 'trace_generation': None}, side=True)
        self.assertEqual(acting & names(), {'timed', *FOCUS, 'game_dailies', 'card_table', 'memory_propose'})
        job = self.controller.submit_job('核对', '核对资料', '只核对资料', scope)
        until(self, lambda: self.controller.jobs.store.get(job['job_id'])['state'] not in ('queued', 'running'), 3)
        self.assertEqual(acting & names(), set())
        self.controller.jobs.close()

    def test_arguments_outside_a_tools_schema_never_reach_the_tool(self):
        self.server.computer_control = ComputerControlConfig('/absent.sock')
        self.server.sessions = Mock(sessions={}, store=None)
        answers, reached = {}, []
        def script(session, prompt, options):
            for tool in self.definitions[-1]:
                required = tool['input_schema'].get('required', ())
                for args in ({**dict.fromkeys(required, 'x'), 'no_such_key': 1}, *([{}] if required else []), 'x'):
                    answers[tool['name'], str(args)] = options['tool_handler'](tool['name'], args)
            yield from integration.chat(session, prompt, options)
        self.script = script
        offer = PersonalAgentRuntime.offer
        def watched(*args):
            made = offer(*args)
            for source in {id(source): source for source, _ in made.tools.values()}.values():
                source.call = lambda name, *rest, call=source.call: (reached.append(name), call(name, *rest))[1]
            return made
        with patch.object(PersonalAgentRuntime, 'offer', watched):
            self.line('你好')
        schema = {key: value for key, value in answers.items() if not key[0].startswith('desktop_')}
        self.assertGreater(len(schema), 60)
        words = lambda node: set(node) | {word for key in ('properties', 'items', 'additionalProperties')  # noqa: E731
            for part in (node.get(key, {}).values() if key == 'properties' else [node.get(key)]) if isinstance(part, dict)
            for word in words(part)}
        # A keyword the check does not know raises there and fails every call of the tool.
        self.assertEqual({tool['name']: words(tool['input_schema']) - KEYWORDS for tool in self.definitions[-1]
                          if words(tool['input_schema']) - KEYWORDS}, {})
        self.assertEqual({key: value['error']['code'] for key, value in schema.items()}, dict.fromkeys(schema, 'invalid_arguments'))
        self.assertEqual(answers['timed', '{}']['error']['message'], '$: missing action')
        self.assertEqual([name for name in reached if not name.startswith('desktop_')], [])

    def test_a_chat_and_a_job_start_with_the_usual_tools_and_every_other_run_with_all_of_its_own(self):
        start = lambda: {d['name'] for d in self.definitions[-1] if not d.get('deferred')}  # noqa: E731
        self.server.computer_control = ComputerControlConfig('/absent.sock')
        self.line('整理资料', scope_id=self.scope_id())
        self.assertEqual(start(), {'knowledge_search', 'knowledge_read', 'lore_read', 'memory_propose', 'timed', 'app_docs_search',
                                   'app_config_change', 'avatar_move', 'ask_user', 'artifact_write', 'work_start', 'work_manage'})
        self.assertGreater(len(self.definitions[-1]), 25)
        self.controller.prepare('side-1', 'hello', Line(self.server), self.server.turn_generation, 'text',
                                {'remember': True, 'reset': None, 'trace_generation': None}, side=True)
        self.assertEqual(start(), {d['name'] for d in self.definitions[-1]})
        job = self.controller.submit_job('核对', '核对资料', '只核对资料', self.scope_id())
        until(self, lambda: self.controller.jobs.store.get(job['job_id'])['state'] not in ('queued', 'running'), 3)
        self.assertEqual(start(), {'knowledge_search', 'knowledge_read', 'document_read', 'artifact_write', 'artifact_read', 'ask_user'})
        self.controller.jobs.close()

    def test_a_turn_offers_the_screen_reading_tools_only_while_the_switches_let_the_screen_be_read(self):
        def offered():
            self.line('你好')
            return {d['name'] for d in self.definitions[-1] if d['name'].startswith(('observation_', 'knowledge_', 'lore_'))}
        plain, screen = {'knowledge_search', 'knowledge_read', 'lore_read'}, {'observation_changes', 'observation_image'}
        permissions = dict.fromkeys(self.server.consent.snapshot()[0], False)
        with patch.object(self.server.consent, 'snapshot', lambda: (permissions, 1)):
            self.assertEqual(offered(), plain)
            permissions['window_text'] = True
            self.assertEqual(offered(), plain | screen)
            texts = ' '.join(d['description'] for d in self.definitions[-1])
            self.assertLessEqual(set(re.findall(r'\b(?:observation|knowledge)_(?!id\b)\w+', texts)), plain | screen)
            self.server.quiet_until = time.time() + 3600
            self.assertEqual(offered(), plain | screen)

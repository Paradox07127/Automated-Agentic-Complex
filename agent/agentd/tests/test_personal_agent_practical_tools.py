"""Practical task receipts, authority boundaries and embodied-response isolation."""
from datetime import datetime, timezone
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))



class EmbodiedResponseTests(unittest.TestCase):
    def test_read_only_role_can_turn_without_file_memory_or_desktop_authority(self):
        from test_character_agent_runtime import RuntimeTests, chat
        case = RuntimeTests()
        case.setUp()
        try:
            calls = []
            case.runtime.native_tools = [{'name': n, 'input_schema': {'type': 'object'}}
                                        for n in ('avatar_face', 'desktop_act')]
            case.runtime.native_handler = lambda name, args, **kw: calls.append(name) or {'accepted': True, 'completed': False}
            # Offered to every mode but refused here, or never offered to this turn.
            refused = {'desktop_act': 'tool_not_allowed_in_mode', 'artifact_write': 'tool_not_allowed_in_mode',
                       'memory_propose': 'tool_not_available', 'work_start': 'tool_not_available'}
            def respond(session, prompt, options):
                for name in ('avatar_face', *refused):
                    value = options['tool_handler'](name, {})
                    if name == 'avatar_face':
                        self.assertFalse(value['completed'])
                    else:
                        self.assertEqual(value['error']['code'], refused[name])
                yield from chat(session, prompt, options)
            case.script = respond
            reply = case.run_agent(allow_actions=False, mode='embodied_only')
            self.assertIsNone(reply.error)
            self.assertIsNone(reply.task_id)
            self.assertEqual(calls, ['avatar_face'])
            self.assertFalse(case.runtime.store.get('run-1')['delivery_eligible'])
        finally:
            case.tearDown()
            case.doCleanups()


if __name__ == '__main__':
    unittest.main()

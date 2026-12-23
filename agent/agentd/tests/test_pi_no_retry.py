"""A Pi session started with retry off sends a failed model call once."""
from dataclasses import replace
from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness.pi_config import PiConfig  # noqa: E402
from character_agent.harness.pi_transport import ManagedPiSession  # noqa: E402
from test_character_agent_pi import FixtureModel, HAS_SDK, NODE, RUNTIME  # noqa: E402
from character_agent.harness.transport import join_reapers  # noqa: E402


@unittest.skipUnless(HAS_SDK, 'Pinned Pi SDK unavailable')
class PiNoRetryTests(unittest.TestCase):
    def run_once(self, **changes):
        model = FixtureModel(status=500, error_message='Internal server error')
        self.addCleanup(model.close)
        tmp = tempfile.TemporaryDirectory()
        config = PiConfig(Path(tmp.name) / 'private', 'endfield-fixture', 'fixture', node=NODE, runtime_dir=RUNTIME,
                          auth_source='none', base_url=model.url)
        session = ManagedPiSession(replace(config, **changes), None, None)
        started = time.monotonic()
        try:
            result = list(session.stream('ping', system_prompt='Reply.', run_id='run-1'))[-1]
        finally:
            session.close(); join_reapers(); tmp.cleanup()
        return model, result, time.monotonic() - started

    def test_retry_off_sends_a_server_error_call_once_and_answers_at_once(self):
        model, result, took = self.run_once(retry=False)
        self.assertEqual((result['success'], result['failure']['code']), (False, 'provider_error'))
        self.assertEqual(len(model.requests), 1)
        self.assertIn('500', result['failure']['detail'])
        self.assertLess(took, 5)

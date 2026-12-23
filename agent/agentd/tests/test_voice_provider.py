"""Local motion generation shares a small graphics card with her voice."""
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.start_motion import HandedOff  # noqa: E402
from infra.service_http import ServiceError  # noqa: E402
from voice.providers.breeze_cpp_proc import Device  # noqa: E402


class HandedOffTest(unittest.TestCase):
    def test_no_motion_is_generated_while_she_speaks_and_her_voice_waits_for_one_that_is(self):
        calls, speaking = [], True
        server = SimpleNamespace(voice=SimpleNamespace(processes=mock.Mock(stop=lambda: calls.append("unload"))),
                                 voice_kind="breeze_cpp", speaking=lambda: speaking)
        client = SimpleNamespace(generate=lambda: calls.append(("generate", handed.holds)))
        handed = HandedOff(client, server, lambda: [Device("GPU", "Vulkan0", "RTX 3070", 7.0, 8.0)])
        with self.assertRaisesRegex(ServiceError, "busy"):
            handed.generate()
        self.assertEqual((calls, handed.holds), ([], 0))
        speaking = False
        handed.generate()
        self.assertEqual((calls, handed.holds), (["unload", ("generate", 1)], 0))


if __name__ == "__main__":
    unittest.main()

"""A video-memory hand-off gives the voice back by itself."""
from pathlib import Path
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import support  # noqa: E402
from voice.providers.breeze_cpp_proc import Device  # noqa: E402
from voice.voice_provider import VramHandoff  # noqa: E402


class VramHandoffTest(unittest.TestCase):
    def test_a_hold_ends_by_itself_after_its_limit(self):
        processes = mock.Mock()
        handoff = VramHandoff(lambda: [Device("GPU", "Vulkan0", "RTX 3070", 7.0, 8.0)])
        handoff.adopt(processes)
        handoff.hold(0.05)
        self.assertTrue(processes.unload.called)
        support.until(self, lambda: processes.load.called)


if __name__ == "__main__":
    unittest.main()

"""The live turn's prompt follows its source and the package's body."""
import threading
import unittest
from unittest.mock import patch

import support  # noqa: F401

import test_character_agent_integration  # noqa: E402

DESKTOP = "standing on"
VOICE = "\nSent by voice: the text is speech recognition"


class LiveTurnTest(unittest.TestCase):
    setUp = test_character_agent_integration.TurnContextTests.setUp

    def turn(self, source):
        self.index += 1
        answer = self.c.prepare('turn-' + str(self.index), '好', threading.Event(), self.server.turn_generation, source,
                                {'remember': True, 'reset': -1})
        self.assertIsNone(answer.error)
        return self.sessions[-1].calls[-1]

    def test_a_voice_turn_says_its_text_is_speech_recognition(self):
        self.assertIn(VOICE, self.turn('voice')['prompt'])
        self.assertNotIn(VOICE, self.turn('text')['prompt'])

    def test_the_system_prompt_follows_the_packages_body(self):
        self.assertNotIn(DESKTOP, self.turn('text')['system_prompt'])  # the fixture packages are text-only
        with patch.object(self.server.characters.package(self.server.character), 'render_enabled', True):
            self.assertIn(DESKTOP, self.turn('text')['system_prompt'])


if __name__ == "__main__":
    unittest.main()

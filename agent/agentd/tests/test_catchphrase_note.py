"""The tail notes that keep her from repeating herself ask for another wording, never for a visible self-correction."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.turn_context import CATCHPHRASE_NOTE, OPENING_NOTE  # noqa: E402


class RepeatNoteTests(unittest.TestCase):
    def test_the_notes_ask_for_another_wording_and_no_word_about_them(self):
        catchphrase = CATCHPHRASE_NOTE.format(3, '"好嘞"')
        self.assertIn('another way from its first word', catchphrase)
        self.assertIn('never mention this note', catchphrase)
        self.assertNotIn('Leave them out', catchphrase)
        self.assertIn('without mentioning this note', OPENING_NOTE)

    def test_the_main_session_rules_name_no_receipt(self):
        from character_agent.turn_context import foreground_instructions
        rules = foreground_instructions({'artifact_verify', 'avatar_facing_status'})
        self.assertNotIn('receipt', rules.lower())
        self.assertIn('citing only tool results', rules)


if __name__ == '__main__':
    unittest.main()

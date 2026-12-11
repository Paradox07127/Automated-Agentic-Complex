import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import support  # noqa: E402,F401
from brain import characters  # noqa: E402
from brain.persona import SECTIONS, render_persona  # noqa: E402
from brain.provider import Mouth  # noqa: E402

PERSONA = characters.card_file(characters.default())


class MouthTest(unittest.TestCase):
    def test_card_renders_every_section_with_tagged_examples(self):
        mouth = Mouth(lore=False)
        text = render_persona(mouth.card)
        for tag in SECTIONS:
            self.assertIn(f"<{tag}>", text)
        self.assertEqual(text.count("<example>"), len(mouth.card["examples"]))

    def test_card_missing_a_section_is_refused(self):
        card = json.loads(PERSONA.read_text(encoding="utf-8"))
        del card["canon"]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "card.json"
            path.write_text(json.dumps(card, ensure_ascii=False), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "canon"):
                Mouth(persona=path)

    def test_familiarity_rules_are_optional_and_follow_the_relationship(self):
        card = json.loads(PERSONA.read_text(encoding="utf-8"))
        card.pop("familiarity_rules", None)
        self.assertNotIn("<familiarity_rules>", render_persona(card))
        card["familiarity_rules"] = "像随口想起来。"
        text = render_persona(card)
        self.assertIn("<familiarity_rules>\n像随口想起来。\n</familiarity_rules>", text)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "card.json"
            path.write_text(json.dumps(card, ensure_ascii=False), encoding="utf-8")
            Mouth(persona=path, lore=False)


if __name__ == "__main__":
    unittest.main()

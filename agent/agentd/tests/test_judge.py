import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.judge import Judge  # noqa: E402

QUESTIONS = [
    {"id": "speak", "type": "yes_no", "text": "要不要开口？"},
]


class RulesBackend:
    name = "rules"

    def __init__(self, rules):
        self.rules = rules

    def answer(self, state, questions, valid):
        return [dict(zip(("value", "prob"), self.rules[q["id"]](state, q)), id=q["id"]) for q in questions]


class FailingBackend:
    name = "fake"

    def answer(self, state, questions, valid):
        raise OSError("secret document")


class JudgeTest(unittest.TestCase):
    def test_a_failed_judgement_is_reported_failed_with_a_sanitized_reason(self):
        seen = []
        judge = Judge(FailingBackend())
        judge.on_decision = lambda kind, attrs, key, **status: seen.append((attrs, status))
        judge.ask("state", QUESTIONS, key="line-1")
        [(attrs, status)] = seen
        self.assertEqual((attrs["backend"], attrs["answers"], attrs["failure_reason"], status),
                         ("fake", [], "decision_failed", {"status": "failed"}))
        self.assertNotIn("secret document", json.dumps(seen))


if __name__ == "__main__":
    unittest.main()

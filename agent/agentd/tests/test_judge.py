import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.judge import Judge  # noqa: E402

QUESTIONS = [
    {"id": "speak", "type": "yes_no", "text": "要不要开口？"},
]


class FailingBackend:
    name = "fake"

    def __init__(self, error):
        self.error = error

    def answer(self, state, questions, valid):
        raise self.error


class JudgeTest(unittest.TestCase):
    def test_a_failed_judgement_is_reported_failed_with_a_sanitized_reason(self):
        for error, reason in ((OSError("secret document"), "decision_failed"), (ValueError("semantic_busy"), "semantic_busy")):
            with self.subTest(reason=reason):
                seen = []
                judge = Judge(FailingBackend(error))
                judge.on_decision = lambda kind, attrs, key, **status: seen.append((attrs, status))
                judge.ask("state", QUESTIONS[:1], key="line-1")
                [(attrs, status)] = seen
                self.assertEqual((attrs["backend"], attrs["answers"], attrs["failure_reason"], status),
                                 ("fake", [], reason, {"status": "failed"}))
                self.assertNotIn("secret document", json.dumps(seen))


if __name__ == "__main__":
    unittest.main()

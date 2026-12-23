import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.judge import Judge, RulesBackend  # noqa: E402

QUESTIONS = [
    {"id": "speak", "type": "yes_no", "text": "要不要开口？"},
    {"id": "next", "type": "choice", "text": "下次多久再看？", "options": ["30s", "2min", "never"]},
    {"id": "salience", "type": "score", "text": "事件多显著？", "scale": [0, 10]},
]


class FakeBackend:
    name = "fake"

    def __init__(self, answers=None, error=None):
        self.answers, self.error, self.calls = answers, error, []

    def answer(self, state, questions, valid):
        self.calls.append((state, questions))
        if self.error:
            raise self.error
        return self.answers


class JudgeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.log = Path(self.tmp.name) / "judge.jsonl"

    def tearDown(self):
        self.tmp.cleanup()

    def lines(self):
        return [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines()]

    def test_forget_during_judgment_does_not_restore_deleted_material(self):
        rules = RulesBackend({"speak": lambda state, q: (False, 0.5), "next": lambda state, q: ("30s", 0.5),
                              "salience": lambda state, q: (5, 0.5)})
        judge = Judge(rules, self.log)
        answer = rules.answer
        def forget(state, questions, valid):
            judge.forget_since(0)
            return answer(state, questions, valid)
        with patch.object(rules, "answer", side_effect=forget):
            judge.ask({"app": "Code"}, QUESTIONS)
        self.assertFalse(self.log.exists() and self.log.read_text(encoding="utf-8"))

    def test_invalid_answers_answer_none(self):
        backend = FakeBackend([{"id": "speak", "value": "yes", "prob": 0.9},
                               {"id": "next", "value": "1h", "prob": 0.9},
                               {"id": "salience", "value": 11, "prob": 0.9}])
        self.assertIsNone(Judge(backend, self.log).ask("s", QUESTIONS))
        self.assertEqual(self.lines()[0]["error"], "ValueError: invalid_answers")

    def test_a_failed_judgement_is_reported_failed_with_a_sanitized_reason(self):
        seen = []
        judge = Judge(FakeBackend(error=OSError("secret document")))
        judge.on_decision = lambda kind, attrs, key, **status: seen.append((attrs, status))
        judge.ask("state", QUESTIONS[:1], key="line-1")
        [(attrs, status)] = seen
        self.assertEqual((attrs["backend"], attrs["answers"], attrs["failure_reason"], status),
                         ("fake", [], "decision_failed", {"status": "failed"}))
        self.assertNotIn("secret document", json.dumps(seen))

    def test_forgetting_hidden_windows_keeps_judgements_that_name_no_window(self):
        rules = RulesBackend({"speak": lambda state, q: (False, 0.5)})
        judge = Judge(rules, self.log)
        ids = {name: judge.ask(state, QUESTIONS[:1])["judge_id"] for name, state in (
            ("dwell", {"category": "work", "dwell_min": 40, "activity": "coding"}),
            ("hidden", {"app": "Mail", "source": "ax"}),
            ("shown", {"app": "Code", "source": "ax"}))}
        for judge_id in ids.values():
            judge.feedback(judge_id, "ignored")
        judge.forget_hidden(lambda window: window.get("app") == "Mail", "app_names")
        kept = [row["judge_id"] for row in self.lines()]
        self.assertEqual(kept, [ids["dwell"], ids["shown"], ids["dwell"], ids["shown"]])
        # A rule on a field the window row lacks still takes it; the row naming no window stays.
        judge.forget_hidden(lambda window: False, "title_patterns")
        self.assertEqual([row["judge_id"] for row in self.lines()], [ids["dwell"], ids["dwell"]])


if __name__ == "__main__":
    unittest.main()

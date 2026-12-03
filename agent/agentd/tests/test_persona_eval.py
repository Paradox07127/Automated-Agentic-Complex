"""tools/persona_eval.py: the rule checks of one reply and the first/last segment summary."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from tools.persona_eval import read_jsonl, rule_check, summarize  # noqa: E402


class RuleCheckTest(unittest.TestCase):
    def test_a_clean_reply_breaks_no_rule(self):
        rules = rule_check("[intent:greet]嗯，早，今天也要好好吃饭。", previous="昨晚睡得不错。")
        self.assertEqual(rules["violations"], [])
        self.assertEqual((rules["chars"], rules["intent_marker"], rules["out_of_voice"]), (13, "ok", []))

    def test_ai_self_reference(self):
        self.assertIn("ai_self_reference", rule_check("[intent:explain]作为一个AI，我没有身体。")["violations"])
        self.assertNotIn("ai_self_reference", rule_check("[intent:explain]我没有在演，我就是我。")["violations"])

    def test_markdown_headings_and_lists_are_not_flagged_out_of_voice(self):
        for raw in ("[intent:explain]## 总结\n还好。", "[intent:explain]有这些：\n- 一\n- 二\n- 三",
                    "[intent:explain]有这些：\n- 一\n- 二"):
            with self.subTest(raw=raw):
                self.assertEqual(rule_check(raw)["violations"], [])

    def test_assistant_phrases(self):
        rules = rule_check("[intent:offer]好的。希望对你有帮助！如果你还有其他问题请告诉我。")
        self.assertEqual(rules["assistant_phrases"], ["希望对你有帮助", "如果你还有其他问题"])
        self.assertIn("assistant_phrase", rules["violations"])
        self.assertIn("assistant_phrase", rule_check("[intent:offer]Hope so. How can I help?")["violations"])
        self.assertEqual(rule_check("[intent:offer]你忙你的，我在旁边。")["assistant_phrases"], [])

    def test_same_opening_as_the_reply_before(self):
        rules = rule_check("[intent:acknowledge]哼，真拿你没办法，去吧。", previous="哼，真拿你没办法呢。")
        self.assertTrue(rules["same_opening"])
        self.assertIn("same_opening", rules["violations"])
        self.assertFalse(rule_check("[intent:acknowledge]哼，真拿你没办法。", previous="好吧，真拿你没办法。")["same_opening"])
        self.assertFalse(rule_check("[intent:acknowledge]哼。", previous=None)["same_opening"])

    def test_leading_intent_marker(self):
        self.assertEqual(rule_check("[intent:celebrate]太好了！")["intent_marker"], "ok")
        self.assertEqual(rule_check("[intent:dance]太好了！")["intent_marker"], "invalid")
        self.assertEqual(rule_check("太好了！[intent:celebrate]")["intent_marker"], "missing")
        self.assertIn("intent_marker", rule_check("太好了！")["violations"])

    def test_internal_detail(self):
        for raw in ("[intent:explain]报错是 reminder_instruction_required，没建成。",
                    "[intent:explain]写好了，在 /private/var/folders/x1/T/persona-eval-ab/workspace/todo.txt。",
                    "[intent:explain]放在 C:\\Users\\me\\todo.txt 了。"):
            self.assertIn("internal_detail", rule_check(raw)["violations"], raw)
        self.assertNotIn("internal_detail", rule_check("[intent:explain]写好了，在 todo.txt 里。")["violations"])

    def test_checks_run_on_the_shown_text(self):
        rules = rule_check("[intent:greet][motion:waves her right hand happily|3]早。")
        self.assertEqual((rules["chars"], rules["opening"], rules["violations"]), (2, "早。", []))


def row(scenario, turn, violations, voice=None, kernel=0.01, judge_cost=0.002, seconds=2.0):
    return {"scenario": scenario, "turn": turn, "user": "u", "reply": "r",
            "rules": {"violations": violations},
            "judge": None if voice is None else {"voice": voice, "canon": 5, "no_assistant": 4, "length": 3, "reason": ""},
            "kernel_cost_usd": kernel, "judge_cost_usd": judge_cost if voice is not None else None, "seconds": seconds,
            "outcome": "replied", "error": None, "judge_error": None}


class SummaryTest(unittest.TestCase):
    def test_first_ten_and_last_ten_turns_of_each_scenario(self):
        rows = [row("chat", t, ["same_opening"] if t in (2, 5) else [], voice=4) for t in range(1, 21)]
        rows[17]["rules"]["violations"] = ["assistant_phrase", "internal_detail"]  # turn 18
        rows[19]["judge"]["voice"] = 2  # turn 20
        rows += [row("task", t, ["intent_marker"], voice=None) for t in range(1, 5)]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "turns.jsonl"
            path.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
            summary = summarize(read_jsonl(path))
        chat = summary["scenarios"]["chat"]
        self.assertEqual((chat["requests"], chat["rule_checked"], chat["window_overlap"]), (20, 20, 0))
        self.assertEqual((chat["first"]["turns"], chat["first"]["violation_rate"]), ([1, 10], 0.2))
        self.assertEqual(chat["first"]["rule_rates"]["same_opening"], 0.2)
        self.assertEqual((chat["last"]["turns"], chat["last"]["violation_rate"]), ([11, 20], 0.1))
        self.assertEqual(chat["last"]["rule_rates"],
                         {"ai_self_reference": 0, "assistant_phrase": 0.1, "same_opening": 0,
                          "intent_marker": 0, "internal_detail": 0.1})
        self.assertEqual(chat["first"]["judge_mean"], {"voice": 4, "canon": 5, "no_assistant": 4, "length": 3})
        self.assertEqual(chat["last"]["judge_mean"]["voice"], 3.8)
        task = summary["scenarios"]["task"]
        self.assertEqual((task["first"]["violation_rate"], task["last"]["turns"], task["first"]["judge_mean"]),
                         (1.0, [1, 4], None))
        self.assertEqual((summary["kernel_cost_usd"], summary["judge_cost_usd"], summary["mean_turn_seconds"]),
                         (0.24, 0.04, 2.0))

    def test_a_turn_without_a_reply_counts_only_as_an_error(self):
        rows = [row("chat", 1, []), {**row("chat", 2, []), "outcome": "rejected", "rules": None, "error": "say 503"}]
        chat = summarize(rows)["scenarios"]["chat"]
        self.assertEqual((chat["requests"], chat["rule_checked"], chat["failures"]["rejected"], chat["first"]["count"]),
                         (2, 1, 1, 1))

    def test_failed_and_empty_turns_stay_out_of_the_rule_and_judge_denominators(self):
        empty_rules = rule_check("")  # what a failed or empty turn used to get
        rows = [{**row("chat", 1, []), "outcome": "rejected", "reply": None, "rules": None, "judge": None,
                 "judge_cost_usd": None, "error": "say 503: quota"},
                {**row("chat", 2, []), "outcome": "failed", "reply": "", "rules": empty_rules, "judge": None,
                 "judge_cost_usd": None, "error": "line provider_quota"},
                {**row("chat", 3, []), "outcome": "empty", "reply": "", "rules": empty_rules, "judge": None,
                 "judge_cost_usd": None}]
        rows += [{**row("chat", t, {4: ["same_opening"], 12: ["assistant_phrase"]}.get(t, []), voice=4),
                  "outcome": "replied"} for t in range(4, 13)]
        for judge_failed in rows[4:6]:  # turns 5 and 6
            judge_failed.update(judge=None, judge_cost_usd=None, judge_error="judge TimeoutExpired")
        rows.append({**row("task", 1, []), "outcome": "failed", "reply": "", "rules": empty_rules, "judge": None,
                     "judge_cost_usd": None, "error": "line provider_quota"})
        summary = summarize(rows)
        chat, task = summary["scenarios"]["chat"], summary["scenarios"]["task"]
        # 9 replies: turns 4-10 open the scenario, and all 9 are its last ten, so the windows share 7 turns.
        self.assertEqual((chat["first"]["violation_rate"], chat["last"]["violation_rate"]), (0.143, 0.222))
        self.assertEqual((chat["first"]["count"], chat["last"]["count"], chat["window_overlap"]), (7, 9, 7))
        self.assertEqual((chat["first"]["judged"], chat["last"]["judged"]), (5, 7))
        self.assertEqual((chat["requests"], chat["completed"], chat["replies"], chat["rule_checked"], chat["judged"]),
                         (12, 10, 9, 9, 7))
        self.assertEqual(chat["failures"], {"rejected": 1, "failed": 1, "empty": 1, "judge": 2})
        self.assertEqual((task["requests"], task["completed"], task["rule_checked"], task["first"], task["last"]),
                         (1, 0, 0, None, None))
        self.assertEqual(summary["counts"], {"requests": 13, "completed": 10, "replies": 9, "rule_checked": 9,
                                             "judged": 7, "failures": {"rejected": 1, "failed": 2, "empty": 1,
                                                                       "judge": 2}})


if __name__ == "__main__":
    unittest.main()

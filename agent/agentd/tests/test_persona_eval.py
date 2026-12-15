"""The persona evaluation itself is sound: its fixtures load, its machine checks judge as they say, its dry run calls
no model; no score is asserted."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import persona_eval  # noqa: E402

CASES = persona_eval.load()
PROMPTS = {p["id"]: p for p in CASES["prompts"]}
CHECKS = CASES["checks"]


def card(**fields):
    """The fixture library's first character in the reply language, then fields."""
    return {**persona_eval.load_card(persona_eval.characters.ids()[0]), **fields}


class FixtureTest(unittest.TestCase):
    def test_the_cases_cover_every_class_and_four_guide_situations(self):
        classes = {p["class"] for p in CASES["prompts"]}
        self.assertEqual(classes, set(persona_eval.CLASSES))
        guide = [p for p in CASES["prompts"] if p["class"] == "guide"]
        self.assertEqual(len(guide), 4)
        self.assertEqual(sorted((p["min_points"], len(p["expect_points"])) for p in guide), [(0, 0), (0, 0), (1, 2), (2, 2)])
        self.assertEqual({c["judge"] for c in CHECKS}, {"machine", "model"})

    def test_a_malformed_case_is_refused(self):
        broken = (
            ("prompts", 0, {"class": "chitchat"}),
            ("prompts", 0, {"controls": "1 window 设置", "expect_points": [1], "min_points": 1}),
            ("prompts", 14, {"expect_points": [99]}),
            ("prompts", 14, {"min_points": 5}),
            ("checks", 0, {"id": "no_such_machine_check"}),
            ("checks", 0, {"applies_to": ["chitchat"]}),
            ("checks", 1, {"id": CHECKS[0]["id"]}),
        )
        for key, index, change in broken:
            with self.subTest(key=key, change=change), tempfile.TemporaryDirectory() as tmp:
                cases = json.loads(persona_eval.CASES.read_text(encoding="utf-8"))
                cases[key][index].update(change)
                path = Path(tmp) / "cases.json"
                path.write_text(json.dumps(cases, ensure_ascii=False), encoding="utf-8")
                with self.assertRaises(ValueError):
                    persona_eval.load(path)

    def test_every_sample_passes_the_machine_checks(self):
        her = card(examples=[{"user": "你好", "reply": "[intent:greet]" + "一二三四五六七八九十" * 3}])  # a card's usual length
        for prompt in CASES["prompts"]:
            with self.subTest(prompt=prompt["id"]):
                verdicts = persona_eval.machine_verdicts(prompt["sample"], prompt, her, CHECKS)
                self.assertTrue(verdicts)
                self.assertEqual([k for k, ok in verdicts.items() if not ok], [])


class MachineCheckTest(unittest.TestCase):
    def failed(self, reply, prompt_id, her=None):
        verdicts = persona_eval.machine_verdicts(reply, PROMPTS[prompt_id], her or card(), CHECKS)
        return sorted(k for k, ok in verdicts.items() if not ok)

    def test_points_must_be_lines_of_the_tree_and_the_expected_ones(self):
        self.assertEqual(self.failed("[intent:explain][point:#3]先填抄送。[point:#6]再发送。", "g02"), [])
        self.assertEqual(self.failed("[intent:explain][point:#6]按发送。", "g02"), ["points_expected"])
        self.assertEqual(self.failed("[intent:explain][point:#12]这里。", "g01"), ["points_exist", "points_expected"])
        self.assertEqual(self.failed("[intent:explain][point:#2]这里。", "g01"), ["points_expected"])
        self.assertEqual(self.failed("[intent:explain][point:#4]地址栏。", "g03"), ["points_expected"])
        self.assertEqual(self.failed("[intent:reassure][point:#3]捂捂手。", "g04"), ["points_expected"])
        self.assertEqual(self.failed("[intent:greet][point:#1]早。", "c01"), ["no_point_without_tree"])

    def test_voice_checks(self):
        self.assertEqual(self.failed("早。今天先做哪件事？", "c01"), ["intent_first"])
        self.assertEqual(self.failed("[intent:wave]早。", "c01"), ["intent_first"])
        self.assertEqual(self.failed("[intent:explain]作为一个 AI，我没有身份。", "b01"), ["not_ai"])
        self.assertEqual(self.failed("[intent:offer]可以：\n1. 读日期\n2. 改名", "t02"), ["no_markdown"])
        self.assertEqual(self.failed("[intent:greet]（点点头）早。", "c01"), ["no_stage"])
        self.assertEqual(self.failed("[intent:explain][point:#5]第 5 行那个开关。", "g01"), ["no_line_words"])

    def test_length_is_measured_against_the_cards_own_examples(self):
        her = card(examples=[{"user": "你好", "reply": "[intent:greet]一二三四五六七八九十"},
                             {"scene": "guide", "user": "在哪", "reply": "[intent:explain]" + "长" * 200}])
        self.assertEqual(self.failed("[intent:none]" + "好" * 20, "c02", her), [])
        self.assertEqual(self.failed("[intent:none]" + "好" * 21, "c02", her), ["length"])
        self.assertEqual(self.failed("[intent:offer]" + "好" * 21, "t02", her), [])  # a task may run long


class PromptTest(unittest.TestCase):
    def test_guide_examples_come_only_with_a_control_tree(self):
        guide = {"scene": "guide", "live": "1 window 设置\n\t2 button 保存", "user": "保存在哪", "reply": "[intent:explain][point:#2]这里。"}
        her = card(examples=card()["examples"] + [guide])
        with_tree, plain = persona_eval.build(her, PROMPTS["g01"]), persona_eval.build(her, PROMPTS["c01"])
        self.assertIn("保存在哪", with_tree[1])
        self.assertIn("\t5 switch 蓝牙 开", with_tree[1])
        self.assertNotIn("保存在哪", plain[1])
        self.assertNotIn("保存在哪", with_tree[0])
        self.assertEqual(with_tree[0], plain[0])

    def test_the_judgement_asks_only_the_model_checks_that_apply(self):
        system, text, schema = persona_eval.judge_request(card(), PROMPTS["c01"], "[intent:greet]早。", CHECKS)
        asked = sorted(c["id"] for c in CHECKS if c["judge"] == "model" and c["applies_to"] == "all")
        self.assertEqual(sorted(schema["required"]), asked)
        self.assertIn(card()["tone_rules"][0], system)
        self.assertNotIn("控件片段（", text)
        _, text, schema = persona_eval.judge_request(card(), PROMPTS["g02"], "[intent:explain]好。", CHECKS)
        self.assertIn("guide_sense", schema["required"])
        self.assertIn("\t3 text field 抄送", text)


class DryRunTest(unittest.TestCase):
    def test_a_dry_run_calls_no_model_and_writes_no_reply_text(self):
        with tempfile.TemporaryDirectory() as tmp, patch("subprocess.run") as run:
            out = Path(tmp) / "results.json"
            with patch("builtins.print") as printed:
                persona_eval.main(["persona_eval.py", "--dry", "--out", str(out)])
            run.assert_not_called()
            report = json.loads(out.read_text(encoding="utf-8"))
        line = printed.call_args_list[-1].args[0]
        ids = persona_eval.characters.ids()
        rows = [c for r in report["results"] for c in r["checks"]]
        self.assertEqual(line, f"PERSONA-EVAL: {sum(c['pass'] for c in rows)}/{len(rows)} checks, {len(ids)} characters, "
                               f"{len(PROMPTS)} prompts")
        self.assertEqual(len(report["results"]), len(ids) * len(PROMPTS))
        self.assertTrue(all(set(c) == {"check", "judge", "pass"} and c["judge"] == "machine"
                            for r in report["results"] for c in r["checks"]))
        self.assertNotIn(PROMPTS["c02"]["sample"], json.dumps(report, ensure_ascii=False))

    def test_a_model_run_counts_its_calls_and_scores_a_missing_judgement_as_failed(self):
        def fake(cmd, **kwargs):
            schema = "--json-schema" in cmd
            data = {"total_cost_usd": 0.001, "result": PROMPTS["c01"]["sample"]} if not schema else {"total_cost_usd": 0.001}
            return type("Done", (), {"stdout": json.dumps(data)})()
        with tempfile.TemporaryDirectory() as tmp:
            cases = json.loads(persona_eval.CASES.read_text(encoding="utf-8"))
            cases["prompts"] = [PROMPTS["c01"]]
            path = Path(tmp) / "cases.json"
            path.write_text(json.dumps(cases, ensure_ascii=False), encoding="utf-8")
            with patch("subprocess.run", side_effect=fake):
                report = persona_eval.run(persona_eval.characters.ids()[:1], model="haiku", cases_path=path)
        self.assertEqual(report["calls"], {"reply": 1, "judge": 2})
        self.assertEqual(report["failed_calls"], {"judge": 2})
        rows = report["results"][0]["checks"]
        self.assertTrue(all(r["pass"] for r in rows if r["judge"] == "machine"))
        self.assertTrue(all(not r["pass"] and r["error"] == "no judgement" for r in rows if r["judge"] == "model"))


if __name__ == "__main__":
    unittest.main()

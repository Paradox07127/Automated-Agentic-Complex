"""What a configuration of MaaEnd does and how it is changed, on a small interface with the parts the real one has: comments, imported
files, options under a choice, a task for another way to control the game, and what the user typed in."""
import json
from unittest.mock import patch

import test_dailies
from play import maaend
from play.dailies import Refused

INTERFACE = """{ // the real files have comments
  "name": "MaaEnd", "languages": {"zh_cn": "zh.json"}, "import": ["tasks/a.json"], /* and
  "import": [] */
}"""
TASKS = {
    "pretask": {"name": "Launch", "label": "$launch"},
    "task": [
        {"name": "Fight", "label": "$fight", "description": "$fight.about", "option": ["Potion", "Days", "Email"]},
        {"name": "Mail", "label": "$mail"},
        {"name": "OnPhone", "controller": ["ADB"]}],
    "option": {
        "Potion": {"type": "switch", "label": "$potion", "default_case": "No", "cases": [{"name": "Yes", "option": ["Kind", "Limits"]}, {"name": "No"}]},
        "Kind": {"label": "$kind", "cases": [{"name": "small", "label": "$small"}, {"name": "large"}], "default_case": "small"},
        "Limits": {"type": "input", "inputs": [{"name": "Most", "default": "3", "verify": "^[1-9]$"}, {"name": "Keep", "default": "10"}]},
        "Days": {"type": "checkbox", "min_count": 1, "default_case": ["Mon", "Tue"], "cases": [{"name": "Mon"}, {"name": "Tue"}, {"name": "Wed"}]},
        "Email": {"type": "input", "inputs": [{"name": "Email", "default": ""}]}}}
WORDS = {"launch": "启动", "fight": "⚔️刷理智", "fight.about": "花掉理智 138&#42;", "mail": "收邮件", "potion": "吃理智药", "kind": "哪种药", "small": "小瓶"}
SECRET = "13800000000"


class SetupTests(test_dailies.MaaEndFixture):
    def setUp(self):
        super().setUp()
        (self.folder / "tasks").mkdir()
        (self.folder / "interface.json").write_text(INTERFACE, encoding="utf-8")
        (self.folder / "tasks/a.json").write_text(json.dumps(TASKS), encoding="utf-8")
        (self.folder / "zh.json").write_text(json.dumps(WORDS), encoding="utf-8")
        change = patch.object(maaend, "mxu_home", lambda program: self.folder)
        change.start()
        self.addCleanup(change.stop)
        self.file = self.folder / "config/mxu-MaaEnd.json"
        saved = json.loads(self.file.read_text(encoding="utf-8"))
        task = lambda name, **more: {"id": name, "taskName": name, "enabled": True, "optionValues": {}, **more}  # noqa: E731
        saved["instances"][0].update(controllerName="Win32", tasks=[
            task("__MXU_PRETASK__Launch"), task("Fight", optionValues={"Email": {"type": "input", "values": {"Email": SECRET}}}),
            task("Mail", enabledByController={"ADB": True}), task("Mail", customName="再收一次", enabled=False), task("OnPhone", enabled=False)])
        self.file.write_text(json.dumps(saved), encoding="utf-8")

    def saved(self):
        return json.loads(self.file.read_text(encoding="utf-8"))

    def refuses(self, *args, **more):
        before = self.file.read_bytes()
        with self.assertRaises(ValueError) as caught:
            self.dailies.change(*args, **more)
        self.assertEqual(self.file.read_bytes(), before, "a refused change is not written, not even in part")
        return caught.exception

    def options(self, task="Fight"):
        return {row["option"]: row for row in self.dailies.setup(task)["options"]}

    def test_the_tasks_are_listed_by_their_names_without_those_that_cannot_run_here(self):
        self.assertEqual(self.dailies.setup(), {"config": "日常", "tasks": [
            {"task": "__MXU_PRETASK__Launch", "name": "启动", "on": True}, {"task": "Fight", "name": "刷理智", "on": True},
            {"task": "Mail", "name": "收邮件", "on": True}, {"task": "Mail#2", "name": "再收一次", "on": False}]})

    def test_a_task_shows_what_counts_as_it_is_set_and_nothing_the_user_typed(self):
        fight = self.dailies.setup("Fight")
        self.assertEqual((fight["about"], [row["option"] for row in fight["options"]]), ("花掉理智 138*", ["Potion", "Days", "Email"]))
        options = self.options()
        self.assertEqual((options["Potion"]["values"], options["Days"]["values"]), (["off"], ["Mon", "Tue"]))
        self.assertTrue(options["Email"]["filled_in_by_user"])
        self.assertNotIn(SECRET, json.dumps(fight))

    def test_changes_are_made_in_order_told_and_leave_the_rest_alone(self):
        before = self.saved()
        told = self.dailies.change("Fight", options=[{"option": "Potion", "values": ["on"]}, {"option": "Kind", "values": ["large"]},
                                                     {"option": "Limits/Most", "values": ["5"]}])
        self.assertEqual([(row["name"], row["before"], row["now"]) for row in told["changed"]],
                         [("吃理智药", ["off"], ["on"]), ("哪种药", ["small"], ["large"]), ("Limits", ["3"], ["5"])])
        now = self.saved()
        values = now["instances"][0]["tasks"][1].pop("optionValues")
        self.assertEqual(values, {"Email": {"type": "input", "values": {"Email": SECRET}}, "Potion": {"type": "switch", "value": True},
                                  "Kind": {"type": "select", "caseName": "large"}, "Limits": {"type": "input", "values": {"Most": "5", "Keep": "10"}},
                                  "Days": {"type": "checkbox", "caseNames": ["Mon", "Tue"]}})
        del before["instances"][0]["tasks"][1]["optionValues"]
        self.assertEqual(now, before)
        self.assertEqual(self.options()["Kind"]["under"], "Potion")

    def test_a_task_is_switched_for_the_way_this_configuration_controls_the_game(self):
        self.assertEqual(self.dailies.change("Mail", on=False)["changed"], [{"task": "Mail", "name": "收邮件", "before": True, "now": False}])
        mail = self.saved()["instances"][0]["tasks"][2]
        self.assertEqual((mail["enabled"], mail["enabledByController"]), (False, {"ADB": True, "Win32": False}))

    def test_what_does_not_exist_or_fit_is_refused_with_what_would(self):
        gone = self.refuses("Nothing", on=True)
        self.assertEqual((str(gone), len(gone.detail["tasks"])), ("no_task", 4))
        self.assertEqual(str(self.refuses("Fight", options=[{"option": "Kind", "values": ["large"]}])), "no_option")
        for option, values in (("Potion", ["maybe"]), ("Days", []), ("Days", ["Sun"]), ("Potion", ["on", "off"])):
            wrong = self.refuses("Fight", on=False, options=[{"option": option, "values": values}])
            self.assertEqual((str(wrong), type(wrong)), ("bad_value", Refused))
        self.assertEqual(str(self.refuses("Fight", options=[{"option": "Potion", "values": ["on"]}, {"option": "Limits/Most", "values": ["12"]}])), "bad_value")
        self.assertEqual(str(self.refuses("Fight", options=[{"option": "Email", "values": ["1"]}])), "own_value")

    def test_a_refused_change_tells_the_task_as_it_still_is(self):
        gone = self.refuses("Fight", on=False, options=[{"option": "Potion", "values": ["on"]}, {"option": "Nothing", "values": ["on"]}])
        self.assertEqual((gone.detail["now"]["on"], gone.detail["now"]["options"][0]["values"]), (True, ["off"]))

    def test_a_maaend_without_the_words_of_the_language_is_told_by_its_own_names(self):
        with patch.object(self.dailies, "language", lambda: "ja"):
            self.assertEqual([task["name"] for task in self.dailies.setup()["tasks"]], ["__MXU_PRETASK__Launch", "Fight", "Mail", "再收一次"])

    def test_what_the_user_wrote_where_a_number_belongs_is_not_read_out(self):
        saved = self.saved()
        saved["instances"][0]["tasks"][1]["optionValues"].update(
            Potion={"type": "switch", "value": True}, Limits={"type": "input", "values": {"Most": SECRET + " mine", "Keep": "7"}})
        self.file.write_text(json.dumps(saved), encoding="utf-8")
        shown = self.options()
        self.assertEqual((shown["Limits/Most"].get("filled_in_by_user"), shown["Limits/Keep"]["values"]), (True, ["7"]))
        self.assertNotIn(SECRET, json.dumps(self.dailies.setup("Fight")))

    def test_a_choice_of_several_tells_how_many_and_a_long_list_that_it_goes_on(self):
        self.assertEqual([self.options()["Days"][key] for key in ("at_least", "at_most")], [1, 3])
        self.assertEqual(self.refuses("Fight", options=[{"option": "Days", "values": []}]).detail["at_least"], 1)
        tasks = json.loads(json.dumps(TASKS))
        tasks["option"]["Days"] = {"cases": [{"name": f"item{n}", "label": "$small" if n == 150 else ""} for n in range(200)]}
        (self.folder / "tasks/a.json").write_text(json.dumps(tasks), encoding="utf-8")
        days = self.options()["Days"]
        self.assertEqual((len(days["choices"]), days["more_choices"]), (100, 100))
        wrong = self.refuses("Fight", options=[{"option": "Days", "values": ["小瓶"]}])
        self.assertEqual(wrong.detail["allowed"], [{"value": "item150", "name": "小瓶"}])

    def test_what_maaend_saved_while_it_was_looked_for_is_kept(self):
        def closing(base):
            saved = self.saved()
            saved["instances"][1]["name"] = "改了名"
            self.file.write_text(json.dumps(saved), encoding="utf-8")
        with patch.object(maaend, "find", closing):
            self.dailies.change("Mail", on=False)
        self.assertEqual(self.saved()["instances"][1]["name"], "改了名")

    def test_an_open_maaend_is_not_written_under(self):
        self.begin()
        self.assertEqual(str(self.refuses("Mail", on=False)), "running")
        self.dailies.close()
        self.assertEqual(str(self.refuses("Mail", on=False)), "already_open")

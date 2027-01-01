"""Arknights' dailies through maa-cli, against tests/fakes/fake_maa_cli.py: a real process with the commands and output of maa-cli."""
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

import support
import test_dailies
from infra.platform import OS_NAME
from play import maa_cli
from play.maa_cli import MaaCli

FAKE = Path(__file__).parent / "fakes" / "fake_maa_cli.py"
STANDARD = ["开始游戏", "公开招募", "基建换班", "信用商店", "刷理智", "领取奖励"]


def alive(pid):
    if OS_NAME == "windows":
        import subprocess
        return str(pid) in subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/NH"], capture_output=True).stdout.decode(errors="replace")
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


class MaaCliTests(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self, "game_dailies")
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name).resolve()
        (self.folder / "tasks").mkdir()
        self.program = self.folder / ("maa-cli.cmd" if OS_NAME == "windows" else "maa")
        self.program.write_text(f'@"{sys.executable}" -I "{FAKE}" "{self.folder}" %*\r\n' if OS_NAME == "windows" else
                                f'#!/bin/sh\nexec "{sys.executable}" -I "{FAKE}" "{self.folder}" "$@"\n', encoding="utf-8")
        self.program.chmod(0o755)
        self.fake()
        self.settings, self.ended, self.steps = {}, [], []
        store = type("Settings", (), {"setting": lambda _, key: self.settings.get(key),
                                      "set_setting": lambda _, key, value: self.settings.update({key: value})})()
        self.make = lambda: MaaCli(store, lambda: "zh-Hans", lambda: None, self.ended.append,
                                   lambda run: self.steps.append([item["state"] for item in run.items]), folder=self.folder / "state")
        self.game = self.make()
        self.game.choose(program=str(self.program))
        self.addCleanup(lambda: self.game.close())

    def fake(self, **setup):
        (self.folder / "fake.json").write_text(json.dumps(setup), encoding="utf-8")

    def own_list(self, name, *tasks):
        (self.folder / "tasks" / f"{name}.json").write_text(json.dumps({"tasks": [
            {"type": kind, **({"name": named} if named else {})} for kind, named in tasks]}), encoding="utf-8")

    def calls(self):
        path = self.folder / "calls.jsonl"
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []

    def runs(self):
        return [call for call in self.calls() if call["args"][0] == "run" and "--dry-run" not in call["args"]]

    def go(self):
        (self.folder / "go").touch()

    def at(self, done):
        return support.until(self, lambda: self.game.run.state == "running" and (p := self.game.run.public())["done"] == done and p, 15)

    def end(self):
        support.until(self, lambda: self.ended, 15, "the run did not end")
        self.assertEqual((self.ended, self.game.current()), ([self.game.run], None))
        return self.game.run.state, self.game.run.told("zh-Hans")[0]

    def refused(self, act):
        with self.assertRaises(ValueError) as caught:
            act()
        return str(caught.exception)

    def test_the_standard_list_runs_as_chosen_and_shows_each_task(self):
        self.game.choose(tasks=["Award", "Fight", "Mall"], stage="CE-6", server="YoStarEN", connection="ADB", address="127.0.0.1:16384")
        self.fake(hold=2, quiet=3)
        self.game.start()
        run = self.at(2)
        self.assertEqual([(t["name"], t["state"]) for t in run["tasks"]],
                         [("开始游戏", "succeeded"), ("信用商店", "succeeded"), ("刷理智", "running"), ("领取奖励", "pending")])
        self.assertEqual(self.steps, [["succeeded", "pending", "pending", "pending"], ["succeeded", "succeeded", "pending", "pending"]])
        self.assertEqual(self.refused(self.game.start), "running")
        [call] = self.runs()
        self.assertEqual((call["args"][-1], call["log"]), ("--batch", ["info", "Never"]))
        listed, profile = (json.loads(Path(call["args"][at] + ".json").read_text(encoding="utf-8")) for at in (1, 3))
        self.assertEqual([task["type"] for task in listed["tasks"]], ["StartUp", "Mall", "Fight", "Award"])
        self.assertEqual((listed["client_type"], listed["tasks"][2]["params"]), ("YoStarEN", {"stage": "CE-6", "medicine": 0, "stone": 0, "series": 0}))
        self.assertEqual(listed["tasks"][1]["params"]["buy_first"], ["Recruitment Permit"])
        self.assertEqual(profile, {"connection": {"preset": "ADB", "address": "127.0.0.1:16384"}})
        self.go()
        self.assertEqual(self.end(), ("succeeded", "明日方舟的「标准日常」跑完了，4 项都做成了"))

    def test_the_standard_list_is_changed_and_a_list_of_the_user_s_own_only_read(self):
        self.assertEqual([task["on"] for task in self.game.setup()["tasks"]], [True] * 6)
        told = self.game.change("Fight", on=False, options=[{"option": "stage", "values": ["CE-6"]}])["changed"]
        self.assertEqual([(row["before"], row["now"]) for row in told], [(True, False), ([""], ["CE-6"])])
        told = self.game.change("Fight", options=[{"option": "stage", "values": [stage]} for stage in ("1-7", "CE-5", "CE-6")])["changed"]
        self.assertEqual([(row["before"], row["now"]) for row in told], [(["CE-6"], ["1-7"]), (["1-7"], ["CE-5"]), (["CE-5"], ["CE-6"])])
        self.game.change("Mall", on=False)
        self.game.change("Fight", on=True)
        self.assertEqual((self.game.public()["tasks"], self.game.setup("Fight")["options"][0]["values"]), (["Recruit", "Infrast", "Fight", "Award"], ["CE-6"]))
        self.assertEqual(self.refused(lambda: self.game.change("StartUp", on=False)), "always_on")
        self.own_list("我的日常", ("Fight", "打一关"), ("Award", None))
        self.game.choose(config="我的日常")
        self.assertEqual([task["name"] for task in self.game.setup()["tasks"]], ["打一关", "领取奖励"])
        self.assertEqual(self.refused(lambda: self.game.change("Fight", on=False)), "own_list")

    def test_a_run_under_way_keeps_its_list(self):
        self.fake(hold=1)
        self.game.start()
        self.at(1)
        self.assertEqual(self.refused(lambda: self.game.change("Fight", on=False)), "running")

    def test_a_run_under_way_is_shown_without_starting_maa_cli_and_its_end_reads_it_anew(self):
        self.own_list("我的日常", ("Fight", None))
        self.fake(hold=1)
        self.game.start()
        self.at(1)
        began = len(self.calls())
        self.own_list("周本", ("Fight", None))
        for _ in range(5):
            self.assertEqual(self.game.public()["run"]["done"], 1)
        self.assertEqual([call["args"] for call in self.calls()[began:]], [])
        self.game.choose(stage="CE-6", connection="ADB", config="删掉的")
        shown = self.game.public()
        self.assertEqual([shown[key] for key in ("stage", "connection", "config", "problem")], ["CE-6", "ADB", "删掉的", "config_gone"])
        self.assertEqual(self.calls()[began:], [])
        self.game.choose(program=str(self.folder / "gone"))
        self.assertEqual(self.game.public()["problem"], "not_found")
        self.game.choose(program=str(self.program), config="周本")
        self.go()
        self.end()
        self.assertEqual((self.game.public()["configs"], self.game.public()["problem"]), (["周本", "我的日常"], None))

    def test_an_end_is_that_of_the_last_task_begun_and_a_cut_summary_is_no_success(self):
        self.fake(quiet=0, ends={"1": "Error"}, hold=2, cut=1)
        self.game.start()
        support.until(self, lambda: [t["state"] for t in self.at(1)["tasks"]][:3] == ["running", "failed", "running"], 15)
        self.go()
        self.assertEqual((self.end()[0], [t["state"] for t in self.game.run.items]), ("failed", ["succeeded", "failed", *["succeeded"] * 4]))

    def test_a_run_whose_end_cannot_be_saved_is_over_and_told(self):
        self.fake(hold=1)
        self.game.start()
        self.at(1)
        with patch.object(self.game.settings, "set_setting", side_effect=sqlite3.OperationalError("database or disk is full")), \
                self.assertLogs("play.dailies", "ERROR"):
            self.go()
            self.assertEqual(self.end()[0], "succeeded")
        self.game.start()

    def test_nothing_else_it_prints_is_kept_logged_or_shown(self):
        with self.assertNoLogs():
            self.fake(ends={"1": "Error"})
            self.game.start()
            self.assertEqual(self.end()[0], "failed")
            self.assertEqual(len(self.steps), len(self.game.run.items) - 1, "the end of the last task is told with the run's")
            self.fake(connects=False)
            self.ended.clear()
            self.game.start()
            self.assertEqual(self.end()[0], "not_begun")
        kept = json.dumps([self.settings, self.game.public(), *self.game.run.told("zh-Hans")], ensure_ascii=False)
        for private in ("SECRET", "13800000000"):
            self.assertNotIn(private, kept)

    def test_the_task_that_failed_is_named_and_kept_over_a_restart(self):
        self.fake(ends={"2": "Error"})
        self.game.start()
        self.assertEqual(self.end(), ("failed", "明日方舟的「标准日常」跑完了，6 项里有 1 项没做成：基建换班。原因写在 maa-cli 的日志里"))
        last = self.make().public()["last"]
        self.assertEqual([(t["name"], t["state"]) for t in last["tasks"]], [(name, "failed" if name == "基建换班" else "succeeded") for name in STANDARD])
        self.assertEqual((last["state"], last["at"] > 1.7e9), ("failed", True))

    def test_without_a_game_no_task_began_whether_it_crashes_or_goes_on_trying(self):
        for connects in (False, "waits"):
            with self.subTest(connects):
                self.fake(connects=connects)
                self.ended.clear()
                self.game.start()
                state, said = self.end()
                self.assertEqual((state, {t["state"] for t in self.game.run.items}), ("not_begun", {"pending"}))
                self.assertIn("多半是没连上游戏", said)
                self.assertFalse(alive(self.runs()[-1]["pid"]))

    def test_a_list_of_the_users_own_shows_its_tasks_and_a_crash_is_no_success(self):
        self.own_list("我的日常", ("StartUp", None), ("Infrast", "换班"), ("Fight", "刷 [CE-6]"))
        self.game.choose(config="我的日常", connection="maa_cli")
        self.fake(crash=2)
        self.game.start()
        self.assertEqual(self.end(), ("failed", "明日方舟的「我的日常」跑完了，3 项里有 1 项没做成：刷 [CE-6]。原因写在 maa-cli 的日志里"))
        self.assertEqual([(t["name"], t["state"]) for t in self.game.run.items], [("开始游戏", "succeeded"), ("换班", "succeeded"), ("刷 [CE-6]", "cancelled")])
        self.assertEqual(self.runs()[0]["args"], ["run", "我的日常", "--batch"])

    def test_a_stop_is_told_once_the_process_is_gone(self):
        with patch.object(maa_cli, "STOP_GRACE", 0.6):
            self.fake(hold=1, stop="ignore")
            self.game.start()
            self.at(1)
            [call] = self.runs()
            self.game.stop()
            if OS_NAME != "windows":  # its stop is by force at once
                self.assertEqual((self.game.run.state, self.game.public()["run"]["stop_asked"], self.ended), ("running", True, []))
                self.assertTrue(alive(call["pid"]))
            self.assertEqual(self.end(), ("stopped", "明日方舟的「标准日常」停下了，6 项里做成了 1 项"))
        self.assertFalse(alive(call["pid"]))

    def test_a_stop_ends_the_run_it_was_asked_for_and_not_the_next(self):
        self.fake(hold=1)
        self.game.start()
        self.at(1)
        with patch.object(maa_cli.threading, "Thread") as late:
            self.game.stop()
        self.go()
        self.end()
        (self.folder / "go").unlink()
        self.ended.clear()
        self.game.start()
        self.at(1)
        late.call_args.kwargs["target"](*late.call_args.kwargs["args"])
        self.assertIsNone(self.game.run.proc.poll())
        self.go()
        self.assertEqual(self.end()[0], "succeeded")

    def test_a_line_she_cannot_say_about_a_task_does_not_end_the_run(self):
        def broken(run):
            raise RuntimeError("no voice")
        with patch.object(self.game, "stepped", broken), self.assertLogs("play.dailies", "ERROR"):
            self.game.start()
            self.assertEqual(self.end()[0], "succeeded")

    def test_a_stop_that_left_no_time_for_the_summary_tells_what_was_done(self):
        for stop in ("silent", None):
            with self.subTest(stop):
                self.fake(hold=2, stop=stop)
                self.ended.clear()
                self.game.start()
                self.at(2)
                self.game.stop()
                self.assertEqual(self.end()[1], "明日方舟的「标准日常」停下了，6 项里做成了 2 项")

    def test_the_two_games_run_side_by_side_and_a_stop_ends_only_its_own(self):
        other = test_dailies.DailiesTests()
        self.addCleanup(other.doCleanups)
        other.setUp()
        self.settings.update(other.settings)
        other.settings = self.settings
        other.begin()
        self.fake(hold=1)
        self.game.start()
        self.at(1)
        other.dailies.stop()
        self.assertEqual(other.end()[0], "stopped")
        self.assertEqual((self.game.run.state, self.ended), ("running", []))
        # The stop record is visible before the fake quits and releases its port.
        self.assertEqual(other.processes[-1].wait(5), 0)
        other.begin()
        self.game.stop()
        self.assertEqual(self.end()[0], "stopped")
        self.assertEqual((other.dailies.run.state, other.calls()), ("running", [["/api/maa/instances/a1/tasks/stop", None]]))
        self.assertEqual([game.public()["last"]["state"] for game in (self.game, other.dailies)], ["stopped", "stopped"])

    def test_it_does_not_start_what_cannot_run(self):
        self.assertIsNone(self.game.public()["problem"])
        self.own_list("空的")
        for setup, chosen, code in (({"refuses": True}, {}, "list_refused"), ({}, {"config": "空的"}, "nothing_today"), ({}, {"config": "删掉的"}, "config_gone"),
                                    ({"core": False}, {"config": None}, "no_core"), ({}, {"program": sys.executable}, "not_maa"),
                                    ({}, {"program": str(self.folder / "gone")}, "not_found")):
            with self.subTest(code):
                self.fake(**setup)
                self.game.choose(**chosen)
                self.assertEqual(self.refused(self.game.start), code)
                if code not in ("list_refused", "nothing_today"):
                    self.assertEqual(self.game.public()["problem"], code)
        self.assertEqual((self.runs(), self.ended), ([], []))

    def test_the_bilibili_server_is_refused_in_playcover_but_only_for_the_standard_list(self):
        self.game.choose(server="Bilibili", connection="PlayCover")
        self.assertEqual((self.game.public()["problem"], self.refused(self.game.start)), ("no_playcover", "no_playcover"))
        self.own_list("周本", ("Fight", None))
        self.game.choose(config="周本")
        self.assertIsNone(self.game.public()["problem"])

    def test_without_a_pick_it_is_found_on_the_path_and_the_users_own_profile_is_used(self):
        self.game.choose(program=None)
        self.assertEqual(self.game.public()["connection"], maa_cli.MAA_PRESETS[0])
        (self.folder / "profiles").mkdir()
        (self.folder / "profiles" / "default.json.bak").touch()
        self.own_list("周本", ("Fight", None))
        self.own_list(".DS_Store")
        with patch.dict(os.environ, PATH=str(self.folder)):
            self.assertEqual(self.game.public()["connection"], maa_cli.MAA_PRESETS[0])
            (self.folder / "profiles" / "default.toml").touch()
            shown = self.game.public()
        self.assertEqual((Path(shown["program"]), shown["picked"], shown["connection"], shown["configs"]), (self.program, False, "maa_cli", ["周本"]))
        with patch.dict(os.environ, PATH=""), patch.object(maa_cli, "agent_cli_dirs", return_value=([], [])):
            self.assertEqual(self.game.public()["problem"], "no_program")

    def test_switched_off_or_closed_its_process_ends_too_and_only_a_close_is_told_at_the_next_start(self):
        for leave, told in ((lambda: self.game.switch(False), []), (lambda: self.game.close(), ["上次我关掉的时候，把还没跑完的明日方舟「标准日常」停下了"])):
            with self.subTest(told=told):
                self.fake(hold=1)
                self.game.start()
                self.at(1)
                leave()
                self.assertFalse(alive(self.runs()[-1]["pid"]))
                self.assertFalse({"dailies", "dailies-stop"} & {thread.name for thread in threading.enumerate()})
                self.assertEqual((self.game.current(), self.ended), (None, []))
                self.game = self.make()
                self.game.resume(True)
                self.assertEqual([run.told("zh-Hans")[0] for run in self.ended], told)
                self.assertEqual(self.game.public()["last"]["state"], "closed")


if __name__ == "__main__":
    unittest.main()

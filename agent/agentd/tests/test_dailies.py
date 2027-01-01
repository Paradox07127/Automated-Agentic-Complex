"""Endfield's dailies through MaaEnd, against tests/fakes/fake_maaend.py: a real process with the ports, answers and files of MXU."""
import json
from pathlib import Path
import random
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import support
from infra.platform import launch
from play import maaend
from play.maaend import MaaEnd, call

FAKE = Path(__file__).parent / "fakes" / "fake_maaend.py"
TASKS = ("VisitFriends", "CreditShopping", "SellProduct")


def free_ports():
    """The first of 3 free ports in a row, below those the systems give out to the tests that run beside this one."""
    while True:
        base = random.randrange(20000, 32000)
        try:
            with socket.create_server(("127.0.0.1", base)), socket.create_server(("127.0.0.1", base + 1)), \
                    socket.create_server(("127.0.0.1", base + 2)):
                return base
        except OSError:
            continue


class MaaEndFixture(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self, "game_dailies")
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder, self.base = Path(folder.name), free_ports()
        self.processes, self.launched, self.ended, self.steps = [], [], [], []
        self.settings = {}
        store = type("Settings", (), {"setting": lambda _, key: self.settings.get(key),
                                      "set_setting": lambda _, key, value: self.settings.update({key: value})})()
        self.fake()
        self.instances(("日常", "a1"), ("周本", "b2"))
        for name, value in (("POLL", 0.02), ("PORTS", 3), ("LOST_LIMIT", 0.4), ("RECORD_LIMIT", 0.4), ("REFUSED_LIMIT", 0.2),
                            ("QUIET_LIMIT", 0.3), ("program_in", lambda folder, name: Path(folder) / name if Path(folder).exists() else None),
                            ("mxu_data", Path)):
            change = patch.object(maaend, name, value)
            change.start()
            self.addCleanup(change.stop)
        self.dailies = MaaEnd(store, lambda: "zh-Hans", lambda: None, self.ended.append,
                              lambda run: self.steps.append([item["state"] for item in run.items]), launch=self.launch)
        self.dailies.choose(folder=str(self.folder), config="日常")
        self.addCleanup(self.stop_all)

    def stop_all(self):
        self.dailies.close()
        port = self.port()
        if port:
            call(port, "POST", "/test/crash")
        for process in self.processes:
            process.kill()
            process.wait()

    def fake(self, **setup):
        (self.folder / "fake.json").write_text(json.dumps(setup), encoding="utf-8")

    def instances(self, *named, **settings):
        (self.folder / "config").mkdir(exist_ok=True)
        saved = {"version": "1", "settings": {"webServerPort": self.base, **settings}, "instances": [
            {"id": ident, "name": name, "tasks": [{"id": f"{ident}-{n}", "taskName": task, "enabled": True, "optionValues": {"phone": "13800000000"}}
                                                  for n, task in enumerate(TASKS)]} for name, ident in named]}
        (self.folder / "config" / "mxu-MaaEnd.json").write_text(json.dumps(saved), encoding="utf-8")

    def history(self, ident, *results):
        (self.folder / "history").mkdir(exist_ok=True)
        (self.folder / "history" / f"{ident}.json").write_text(json.dumps([
            {"id": f"old-{n}", "result": result, "tasks": [{"name": "旧的", "status": result}], "logs": []}
            for n, result in enumerate(results)]), encoding="utf-8")

    def launch(self, program, arguments):
        self.launched.append(arguments)
        self.processes.append(subprocess.Popen([sys.executable, "-I", str(FAKE), str(self.folder), *arguments]))

    def port(self):
        return next((port for port in range(self.base, self.base + 3) if call(port, "GET", "/api/heartbeat")), None)

    def begin(self):
        self.dailies.start()
        support.until(self, lambda: self.dailies.run.state == "preparing", 15, "MaaEnd not found")
        self.fake_port = self.port()
        self.do("begin")
        support.until(self, lambda: self.dailies.run.state == "running")

    def do(self, act):
        self.assertEqual(call(self.fake_port, "POST", "/test/" + act), {"ok": True})

    def end(self):
        support.until(self, lambda: self.ended, 10, "the run did not end")
        self.assertEqual(self.ended, [self.dailies.run])
        self.assertIsNone(self.dailies.current())
        self.assertIsNone(self.dailies.public()["run"])
        return self.dailies.run.state, self.dailies.run.told("zh-Hans")[0]

    def calls(self):
        path = self.folder / "calls.json"
        while path.exists():
            try:
                return json.loads(path.read_text(encoding="utf-8"))
            except PermissionError:  # Windows refuses a file for the moment in which MaaEnd replaces it
                time.sleep(0.01)
        return []

    def refused(self, act):
        with self.assertRaises(ValueError) as caught:
            act()
        return str(caught.exception)


class DailiesTests(MaaEndFixture):
    def test_a_run_shows_each_task_and_ends_with_what_its_history_says(self):
        self.history("a1", "failed")
        self.begin()
        self.assertEqual(json.loads((self.folder / "argv.json").read_text(encoding="utf-8")),
                         ["--autostart", "--instance", "日常", "--quit-after-run"])
        self.assertEqual([t["name"] for t in self.dailies.run.items], [task + "项" for task in TASKS])
        self.do("finish?status=succeeded")
        run = support.until(self, lambda: (p := self.dailies.run.public())["done"] == 1 and p)
        self.assertEqual([t["state"] for t in run["tasks"]], ["succeeded", "running", "pending"])
        support.until(self, lambda: self.steps)
        self.assertEqual(self.refused(self.dailies.start), "running")
        self.do("finish?status=succeeded")
        self.do("finish?status=succeeded")
        self.assertEqual(self.end(), ("succeeded", "终末地的「日常」跑完了，3 项都做成了"))
        self.assertEqual(self.steps[0], ["succeeded", "running", "pending"])
        self.assertTrue(all({"running", "pending"} & set(step) for step in self.steps), "the end of the last task is the end of the run")
        self.assertNotIn("SECRET", json.dumps(self.dailies.run.public()))
        self.assertNotIn("13800000000", json.dumps(self.dailies.run.public()))
        self.assertEqual(self.processes[0].wait(5), 0)

    def test_a_history_read_while_it_is_written_is_read_again(self):
        self.begin()
        path = self.folder / "history" / "a1.json"
        path.parent.mkdir()
        path.write_text('[{"id": "half', encoding="utf-8")
        self.do("finish?status=succeeded")
        support.until(self, lambda: self.ended or self.dailies.run.public()["done"] == 1)
        self.assertEqual(self.ended, [])
        # The writer can replace its partial history just as the reader finds the file.
        stat, removed = Path.stat, threading.Event()
        def replacing(file, *args, **kwargs):
            info = stat(file, *args, **kwargs)
            if file == path and not removed.is_set():
                file.unlink()
                removed.set()
            return info
        with patch.object(Path, "stat", replacing):
            self.assertTrue(removed.wait(support.HANG))
        self.do("finish?status=succeeded")
        self.do("finish?status=succeeded")
        self.assertEqual(self.end()[0], "succeeded")

    def test_the_task_that_failed_is_named(self):
        self.begin()
        for status in ("succeeded", "failed", "succeeded"):
            self.do("finish?status=" + status)
        self.assertEqual(self.end(), ("failed", "终末地的「日常」跑完了，3 项里有 1 项没做成：CreditShopping。原因写在 MaaEnd 的日志里"))

    def test_a_stop_is_told_once_maaend_has_stopped(self):
        self.fake(stop="ignore")
        self.begin()
        self.do("finish?status=succeeded")
        self.dailies.stop()
        # The fake records the call before the watcher receives the reply and clears the pending stop.
        support.until(self, lambda: not self.dailies._unsent and self.calls())
        self.assertEqual((self.dailies.run.state, self.ended), ("running", []))
        self.assertTrue(self.dailies.run.public()["stop_asked"])
        self.dailies.stop()  # the user asks once more
        support.until(self, lambda: len(self.calls()) > 1)
        self.do("finish?status=cancelled")
        self.do("finish?status=cancelled")
        self.end()
        self.assertEqual(self.calls(), [["/api/maa/instances/a1/tasks/stop", None]] * 2)

    def test_a_stopped_run_tells_what_was_done(self):
        self.begin()
        self.do("finish?status=succeeded")
        self.dailies.stop()
        self.assertEqual(self.end(), ("stopped", "终末地的「日常」停下了，3 项里做成了 1 项"))

    def test_a_connection_lost_on_the_way_to_a_stop_is_neither_a_stop_nor_a_success(self):
        """Another configuration succeeded yesterday, and so did this one."""
        self.history("a1", "succeeded")
        self.history("b2", "succeeded")
        self.fake(stop="crash")
        self.begin()
        self.dailies.stop()
        self.assertEqual(self.end(), ("unknown", "和 MaaEnd 断了联系，不确定终末地的「日常」停没停。请看一眼 MaaEnd"))
        self.assertEqual({path for path, _ in self.calls()}, {"/api/maa/instances/a1/tasks/stop"})

    def test_a_refused_stop_is_not_told_as_one(self):
        self.fake(stop="refuse")
        self.begin()
        self.dailies.stop()
        support.until(self, lambda: len(self.calls()) > 1)
        self.assertEqual((self.dailies.run.state, self.ended), ("running", []))

    def test_a_stop_before_the_first_task_ends_the_preparations(self):
        self.dailies.start()
        support.until(self, lambda: self.dailies.run.state == "preparing", 15)
        self.dailies.stop()
        self.assertEqual(self.end(), ("stopped", "终末地的「日常」停下了，一项都还没开始做"))
        self.assertEqual({(path, body["stop"]) for path, body in self.calls()}, {("/api/maa/instances/a1/pretask/stop", True)})

    def test_a_task_that_begins_in_spite_of_the_stop_is_stopped(self):
        with patch.object(maaend, "QUIET_LIMIT", 60):
            self.dailies.start()
            support.until(self, lambda: self.dailies.run.state == "preparing", 15)
            self.fake_port = self.port()
            self.dailies.stop()
            support.until(self, self.calls)
            self.do("begin")
            self.assertEqual(self.end()[0], "stopped")
        self.assertEqual(self.calls()[-1][0], "/api/maa/instances/a1/tasks/stop")

    def test_a_game_that_is_not_found_is_told(self):
        self.dailies.start()
        support.until(self, lambda: self.dailies.run.state == "preparing", 15)
        self.fake_port = self.port()
        self.do("refuse")
        self.assertEqual(self.end()[0], "not_begun")

    def test_a_maaend_that_never_answers_is_told(self):
        with patch.object(maaend, "OPEN_LIMIT", 0.1), patch.object(self.dailies, "launch", lambda *_: None):
            self.dailies.start()
            self.assertEqual(self.end()[0], "not_opened")

    def test_the_program_that_goes_on_as_administrator_is_followed(self):
        self.fake(elevates=True)
        self.begin()
        self.assertEqual(self.processes[0].wait(5), 0)
        self.dailies.stop()
        self.assertEqual(self.end()[0], "stopped")

    def test_the_next_port_is_followed_when_another_program_has_the_first(self):
        with socket.create_server(("127.0.0.1", self.base)) as other:
            threading.Thread(target=self.hang_up, args=(other,), daemon=True).start()
            self.begin()
            self.assertEqual(self.fake_port, self.base + 1)
            self.dailies.stop()
            self.end()

    @staticmethod
    def hang_up(listener):
        while True:
            try:
                listener.accept()[0].close()
            except OSError:
                return

    def test_a_result_that_was_not_written_is_told_from_the_tasks(self):
        self.fake(records=False, stop="ignore")
        self.begin()
        with patch.object(maaend, "LOST_LIMIT", 0.2):
            for _ in TASKS:
                self.do("finish?status=succeeded")
            self.assertIn(self.end()[0], ("succeeded", "unknown"))  # by whether it answers once more before it quits

    def test_it_does_not_start_what_it_could_not_follow_or_the_user_did_not_pick(self):
        self.launch(None, ["--autostart", "--instance", "周本"])
        support.until(self, self.port, 15)
        self.launched.clear()
        self.assertEqual(self.refused(self.dailies.start), "already_open")
        self.instances(("周本", "b2"), ("月卡", "c3"))
        self.assertEqual(self.refused(self.dailies.start), "config_gone")
        self.assertEqual(self.dailies.public()["configs"], ["周本", "月卡"])
        self.instances(("日常", "a1"), webServerEnabled=False)
        self.assertEqual((self.refused(self.dailies.start), self.dailies.public()["problem"]), ("web_off", "web_off"))
        (self.folder / "config" / "mxu-MaaEnd.json").write_text("{", encoding="utf-8")
        self.assertEqual(self.dailies.public()["problem"], "unreadable")
        (self.folder / "config" / "mxu-MaaEnd.json").unlink()
        self.assertEqual(self.dailies.public()["problem"], "no_configs")
        self.dailies.choose(folder=str(self.folder / "elsewhere"))
        self.assertEqual(self.dailies.public()["problem"], "not_found")
        self.assertEqual(self.launched, [])

    def test_the_program_is_found_as_each_system_lays_it_out(self):
        for system, inner in (("win32", "MaaEnd.exe"), ("darwin", "MaaEnd.app/Contents/MacOS/MaaEnd")):
            with self.subTest(system), patch.object(launch.sys, "platform", system):
                self.assertIsNone(launch.program_in(self.folder / system, "MaaEnd"))
                (self.folder / system / inner).parent.mkdir(parents=True)
                (self.folder / system / inner).touch()
                self.assertEqual(launch.program_in(self.folder / system, "MaaEnd"), self.folder / system / inner.split("/")[0])

    def test_the_only_configuration_needs_no_pick(self):
        self.dailies.choose(config=None)
        self.assertEqual(self.dailies.public()["problem"], "no_config")
        self.instances(("日常", "a1"))
        self.assertEqual((self.dailies.public()["problem"], self.dailies.public()["config"]), (None, "日常"))

    def test_another_program_on_mxu_is_not_taken_for_maaend(self):
        self.fake(name="MaaOther")
        self.launch(None, ["--autostart"])
        support.until(self, self.port, 15)
        self.assertIsNone(maaend.find(self.base))

    def test_a_program_that_is_no_mxu_does_not_hide_a_maaend_behind_it(self):
        mine = {"interface": {"name": "MaaEnd"}}
        for other in ({"ok": True}, {"interface": None}, [1]):
            answers = {(self.base, "/api/interface"): other, (self.base + 1, "/api/interface"): mine}
            with self.subTest(other), patch.object(maaend, "call", lambda port, method, path: answers.get((port, path), {"ok": True})):
                self.assertEqual(maaend.find(self.base), (self.base + 1, mine))

    def test_a_run_over_before_maaend_was_seen_is_told_from_its_history(self):
        with patch.object(self.dailies, "launch", lambda *_: self.history("a1", "failed")):
            self.dailies.start()
            self.assertEqual(self.end()[0], "failed")

    def test_a_task_shows_the_label_it_has_or_its_own_name(self):
        self.fake(labels=["上门拜访", None])
        self.begin()
        self.assertEqual([t["name"] for t in self.dailies.run.items], ["上门拜访", "CreditShopping", "SellProduct项"])

    def test_switched_off_it_has_no_thread_and_sends_nothing(self):
        self.begin()
        self.dailies.switch(False)
        self.assertNotIn("dailies", {thread.name for thread in threading.enumerate()})
        with patch.object(maaend, "call", side_effect=AssertionError("a request")):
            self.assertIsNone(self.dailies.current())
            self.dailies.resume(True)
        self.assertEqual((self.ended, self.calls()), ([], []))
        self.assertTrue(call(self.fake_port, "GET", "/api/heartbeat"))  # the user's own program goes on

    def test_a_run_left_in_a_slow_answer_leaves_the_next_one_alone(self):
        self.begin()
        first, asked, answer, real = self.dailies.run, threading.Event(), threading.Event(), call

        def slow(port, method, path, body=None):
            if path == "/api/maa/state" and threading.current_thread() is watcher:
                asked.set()
                answer.wait(15)
            return real(port, method, path, body)
        watcher = self.dailies._thread
        with patch.object(maaend, "call", slow), patch.object(watcher, "join", lambda _: None):
            self.assertTrue(asked.wait(15))
            self.dailies.switch(False)
            next_one = threading.Thread()
            self.dailies.run, self.dailies._thread = object(), next_one
            answer.set()
            watcher.__class__.join(watcher, 15)
        self.assertIs(self.dailies._thread, next_one)
        self.dailies.run = self.dailies._thread = None
        self.assertEqual((self.ended, first.state, self.dailies._row()["last"]["state"]), ([], "running", "lost"))

    def test_a_program_that_runs_is_followed_though_the_settings_cannot_be_written(self):
        with patch.object(self.dailies, "choose", side_effect=OSError("disk full")), self.assertRaises(OSError):
            self.dailies.start()
        self.assertIsNotNone(self.dailies.current())

    def test_a_run_agentd_was_restarted_in_is_told_as_lost_and_not_begun_again(self):
        self.begin()
        self.dailies.close()
        self.launched.clear()
        self.dailies.resume(True)
        self.assertEqual((self.ended[0].state, self.launched), ("lost", []))
        self.dailies.resume(True)
        self.assertEqual(len(self.ended), 1)

    def test_a_run_left_with_the_plug_in_off_is_not_told_when_it_is_on_again(self):
        self.dailies.choose(running="日常")
        self.dailies.resume(False)
        self.dailies.resume(True)
        self.assertEqual(self.ended, [])


if __name__ == "__main__":
    unittest.main()

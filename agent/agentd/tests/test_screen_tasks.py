"""The ten-minute summary keeps the task list up to date: over the real HTTP server, with a fixture model."""
import json
from pathlib import Path
import time
import unittest

import support
from support import budget_store, give_stores, open_timeline
import test_server
from brain.egress import EgressPolicy
from character_agent.integration import CharacterAgentController
from character_agent.services.observation import TASK_FRESH, TASK_KEEP
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from observation.capture import PICTURE_REPEAT, CaptureManager
from observation.summary import SEGMENT_S, SETTLE_S, Summarizer
from test_character_agent_runtime import FakeSession

T0 = time.time() // SEGMENT_S * SEGMENT_S - 6 * SEGMENT_S
PNG = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (16).to_bytes(4, "big") * 2


def task(key, state, title="改渲染测试", progress="改到一半", next_step=""):
    return {"key": key, "title": title, "state": state, "progress": progress, "next_step": next_step}


class ScreenTasksTest(test_server.FeedServerCase):
    request = test_server.SayTest.request

    def setUp(self):
        super().setUp()
        self.server._stopped.set()  # its ticks would summarize and sync by themselves
        self.server._ticker.join(2)
        self.root = Path(self.tmp.name) / "tasks"
        self.root.mkdir()
        s = self.server
        self.db = give_stores(self, s, self.root)
        s.egress = EgressPolicy()
        s.share_screen_text = s.share_typed_text = True
        self.blacklist = Blacklist(self.root / "blacklist.json")
        s.attention = AttentionStore(self.root / "attention.sqlite", self.blacklist)
        self.addCleanup(s.attention.close)
        open_timeline(self, self.root / "timeline.sqlite", self.blacklist, s)
        self.asked, self.answer, self.during = [], [], lambda: None

        def factory(definitions):
            def script(session, prompt, options):
                evidence = json.loads(prompt)["evidence"]
                self.asked.append(evidence)
                for picture in evidence.get("pictures", ()):
                    yield from session.use(options, "observation_image", {"observation_id": picture["observation_id"]})
                self.during()
                yield {"type": "result", "success": True, "model": "fixture", "text": json.dumps(
                    {"title": "t", "summary": "s", "threads": [], "tasks": self.answer})}
            return FakeSession(script)
        self.agent = s.character_agent = CharacterAgentController(s, self.root, session_factory=factory)
        self.agent.settings.save({"backend": "codex", "runtime_source": "local"})
        self.observations = self.agent.observations
        self.told = []
        self.observations.on_tasks = lambda known, made: self.told.append(
            ([(t["key"], t["state"]) for t in known], [(t["key"], t["state"]) for t in made]))

    def summarize(self, n, *tasks, app="Xcode", late=70):
        """The summary of segment n, made `late` seconds after its end, answers with tasks."""
        segment = T0 + n * SEGMENT_S
        self.answer = list(tasks)
        self.server.timeline.ingest([{**dict.fromkeys(("bundle_id", "pid", "window_id", "url_host", "target", "keys", "text")),
                                      "ts": segment + 1, "kind": "screen_text", "app": app, "window_title": f"{app} window",
                                      "tree": {"mode": "screen_text", "text": f"text {n}"}}])
        self.observations.clock = lambda: segment + SEGMENT_S + late
        Summarizer(self.server)._run(int(segment))

    def page(self):
        status, body = self.request("GET", "/task-understanding")
        self.assertEqual(status, 200)
        return body["tasks"]

    def titles(self):
        return [(t["title"], t["state"]) for t in self.page()]

    def test_with_the_text_switch_off_what_is_typed_is_kept_without_the_window_it_was_typed_in(self):
        typed = support.typed(time.time(), "写给客户", app="Mail", window_title="旧标题", url_host="old.example", doc="https://old.example/1",
                              target={"role": "AXTextArea", "title": "旧输入框", "value": None})
        self.observations.clock = time.time
        self.server.privacy_config = str(self.root / "config.json")
        Path(self.server.privacy_config).write_text('{"share_typed_text": true}', encoding="utf-8")
        self.server.sync_privacy()
        self.assertEqual(self.request("POST", "/context/timeline", {"records": [typed]}), (200, {"stored": 1, "dropped": 0}))
        kept = self.server.timeline.db.execute("SELECT * FROM timeline WHERE text IS NOT NULL").fetchall()
        self.assertIn("Mail", str(kept))
        self.assertNotRegex(str(kept), "旧|old")

    def test_one_call_of_each_ten_minutes_moves_the_tasks_and_tells_her_only_what_is_new_now(self):
        self.summarize(0, task("render", "working"), task("report", "waiting", "写周报"))
        self.summarize(1, task("render", "blocked", progress="少一个声明"))
        self.assertEqual(self.titles(), [("改渲染测试", "blocked"), ("写周报", "waiting")])
        self.assertEqual(len(self.asked), 2)
        self.assertEqual([t["key"] for t in self.asked[1]["tasks"]["current"]], ["render", "report"])
        self.summarize(2, task("report", "result", "写周报"), late=TASK_FRESH + 60)  # a machine that slept: no news any more
        self.assertEqual(self.titles()[0], ("写周报", "result"))
        self.assertEqual(self.told, [([], [("render", "working"), ("report", "waiting")]),
                                     ([("render", "working"), ("report", "waiting")], [("render", "blocked")])])
        self.observations.clock = lambda: T0 + 2 * SEGMENT_S + TASK_KEEP + 1
        self.assertEqual(self.titles(), [("写周报", "result")])

    def test_until_the_text_switch_is_answered_no_model_gets_what_was_made_of_the_screen_and_the_user_still_sees_it(self):
        self.server.share_typed_text = True
        self.summarize(0, task("render", "working"))
        tasks, summary, last = self.observations, f"tl-{int(T0)}", T0 + SEGMENT_S
        reads = lambda: (len(tasks.tasks()), len(tasks.tasks_before(last)["current"]), tasks.get(summary) is not None,  # noqa: E731
                         len(tasks.search(kind="summaries")["items"]), len(self.server.summaries.before(last, 3)), len(self.server.summaries.latest()))
        self.assertEqual(reads(), (1, 1, True, 1, 1, 1))
        self.server.privacy_config = str(self.root / "config.json")
        Path(self.server.privacy_config).write_text('{"share_screen_text": "ask", "share_typed_text": true}', encoding="utf-8")
        self.server.sync_privacy()
        self.assertEqual(reads(), (0, 0, False, 0, 0, 0))
        self.assertEqual(len(tasks.tasks(own_page=True)), 1)

    def test_a_correction_holds_against_later_summaries_and_a_rejected_task_stays_away(self):
        self.summarize(0, task("render", "working"), task("shop", "working", "挑耳机"))
        render, shop = self.page()
        correct = lambda row, revision, **body: self.request("POST", f"/task-understanding/{row['id']}/correct",  # noqa: E731
                                                             {"revision": revision, **body})
        self.assertEqual(correct(render, 1, action="correct", text="修 CI")[0], 200)
        self.assertEqual(correct(render, 1, action="correct", text="别的")[0], 409)
        self.assertEqual(correct(shop, 1, action="reject")[0], 200)
        self.assertEqual([(t["title"], t["progress"], t["corrected"]) for t in self.page()], [("修 CI", "", True)])
        self.summarize(1, task("render", "working", progress="跑完一次"), task("shop", "working", "挑耳机"))
        self.assertEqual([(t["title"], t["progress"]) for t in self.page()], [("修 CI", "跑完一次")])
        given = self.asked[-1]["tasks"]
        self.assertEqual([t["title"] for t in given["current"] + given["rejected"]], ["修 CI", "挑耳机"])
        for n in range(2, 170, 40):  # 28 hours of work on it, past what a rejected task stays away
            self.summarize(n, task("render", "working"))
        self.assertEqual([t["title"] for t in self.page()], ["修 CI"])
        self.assertEqual(self.asked[-1]["tasks"]["rejected"], [])

    def test_tasks_go_with_what_they_were_made_from(self):
        def gone(how, left=()):
            with self.subTest(how):
                self.assertEqual(self.titles(), list(left))
        self.summarize(0, task("bank", "working", "查账单"), app="Bank")
        self.summarize(2, task("render", "working"), app="Xcode")
        self.assertEqual(len(self.page()), 2)
        self.request("POST", "/blacklist", {"field": "app_names", "value": "Bank", "delete_existing": True})
        gone("excluded app")  # the second summary was given the first one's task
        self.assertEqual(self.server.activity_db.execute("SELECT count(*) FROM observation_analyses").fetchone(), (0,))
        self.blacklist.remove("app_names", "Bank")
        self.summarize(3, task("render", "working"))
        self.assertEqual(len(self.page()), 1)
        self.server.share_screen_text = False
        gone("switch off")
        self.server.share_screen_text = True
        gone("switch on again")

    def test_a_deletion_during_the_run_keeps_neither_summary_nor_tasks(self):
        def delete():
            self.server.timeline.clear()
            self.observations.clear()
        self.during = delete
        self.summarize(0, task("render", "working"))
        self.assertEqual((self.page(), self.server.summaries.summarized()), ([], set()))

    def test_a_character_gets_the_tasks_of_her_own_time_only(self):
        self.summarize(0, task("render", "working"))
        self.server.character = "birch"
        self.assertEqual(self.page(), [])
        self.db.execute("INSERT OR REPLACE INTO memory_settings VALUES ('character_came', ?)",
                        (json.dumps([[0, "aster"], [T0 + SEGMENT_S, "birch"]]),))
        self.db.commit()
        self.assertIsNone(self.observations.tasks_before(int(T0)))
        self.summarize(1, task("other", "working", "挑耳机"))
        self.assertEqual(self.asked[-1]["tasks"]["current"], [])
        self.assertEqual(self.titles(), [("挑耳机", "working")])

    def test_a_window_without_text_is_pictured_a_few_times_in_ten_minutes_for_its_summary(self):
        front, clock = {"app": "Canvas", "bundle_id": "x.canvas", "window_id": 9, "title": "Board"}, [T0]
        s = self.server
        s.share_background_screenshots = s.share_screenshots = True
        capture = s.capture = CaptureManager(s.feed, self.blacklist, lambda: front, budget_store(self), clock=lambda: clock[0],
                                             vision=object(), share_text=True)
        capture.on_image = self.observations.ingest_image
        s.sync_privacy()
        self.observations.clock = lambda: clock[0]
        capture.text({**front, "text": "tool", "source": "ax", "secure_input": False, "request_id": None})
        taken = []
        for second in range(SEGMENT_S):  # the user leaves after 400 s
            clock[0] += 1
            capture.tick(away=second >= 400)
            for request_id in list(capture.open):
                taken.append(second)
                self.assertEqual(capture.image(request_id, 9, PNG + str(second).encode())[0], 202)
        self.assertEqual(len(taken), 2)
        self.assertGreaterEqual(taken[1] - taken[0], PICTURE_REPEAT)
        self.assertEqual(capture.look()[0], 202)  # the user's own looks keep their room
        self.summarize(0, task("board", "working", "画架构图"))
        self.assertEqual([p["app"] for p in self.asked[-1]["pictures"]], ["Canvas", "Canvas"])
        self.assertEqual(self.server.summaries.between(T0, T0 + 1)[0]["requires"], ["window_text", "background_screenshots"])
        s.share_background_screenshots = False
        self.assertEqual((self.page(), s.summaries.summarized()), ([], set()))

    def test_background_screenshots_alone_picture_the_front_window_for_its_summary_unless_it_is_hidden(self):
        front, clock = {"app": "Canvas", "bundle_id": "x.canvas", "window_id": 9, "title": "Board"}, [T0]
        s = self.server
        s.share_screen_text = s.share_typed_text = False
        s.share_background_screenshots = True
        s.clock = self.observations.clock = lambda: clock[0]
        capture = s.capture = CaptureManager(s.feed, self.blacklist, lambda: front, budget_store(self), clock=lambda: clock[0],
                                             vision=object())
        capture.on_image = self.observations.ingest_image
        s.sync_privacy()
        self.blacklist.add("app_names", "Canvas")
        capture.tick()
        self.assertEqual(capture.open, {})
        self.blacklist.remove("app_names", "Canvas")
        capture.secure_input(True)
        capture.tick()
        self.assertEqual(capture.open, {})
        capture.secure_input(False)
        capture.tick()
        [request_id] = capture.open
        self.assertEqual(capture.image(request_id, 9, PNG + b"board")[0], 202)
        capture.tick()
        self.assertEqual(capture.open, {}, "one in PICTURE_REPEAT")
        clock[0] += SEGMENT_S + SETTLE_S
        summarizer = Summarizer(s)
        summarizer.tick()
        summarizer.thread.join()
        [made] = s.summaries.between(T0, T0 + 1)
        self.assertEqual((made["requires"], "Canvas" in made["text"]), (["background_screenshots"], True))
        s.sync_privacy(["window_text"])
        self.assertEqual(s.summaries.summarized(), {T0}, "the other switches keep it")
        s.share_background_screenshots = False
        s.sync_privacy()
        self.assertEqual(s.summaries.summarized(), set())


if __name__ == "__main__":
    unittest.main()

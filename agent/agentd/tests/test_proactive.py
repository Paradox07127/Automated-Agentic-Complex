import datetime
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import types
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import DEFAULTS, Blacklist  # noqa: E402
from support import deny_blacklist, HANG, NO_LOG, NO_SESSIONS  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from brain.persona import PROMPT_USER  # noqa: E402
from character.gate import LESS_STEP, Gate  # noqa: E402
from character.judge import Judge  # noqa: E402
from character.proactive import DWELL, Proactive  # noqa: E402
from daemon.main import named_sessions  # noqa: E402
from sessions.registry import Registry  # noqa: E402
import test_server  # noqa: E402
import test_turn  # noqa: E402

T0 = 1792300000.0
CODE = {"app": "Code", "bundle_id": "com.microsoft.VSCode", "pid": 11, "window_id": 2, "title": "SECRET-TITLE"}
SAFARI = {"app": "Safari", "bundle_id": "com.apple.Safari", "pid": 10, "window_id": 1, "title": "新闻"}
WECHAT = {"app": "WeChat", "bundle_id": "com.tencent.xinWeChat", "pid": 12, "window_id": 3, "title": "聊天"}
DIALOG = {"role": "AXWindow", "subrole": "AXDialog"}


def beat(ts, front, **extra):
    return {"ts": ts, "front": front, "mouse": None, "idle_s": 0.0, "locked": False, "asleep": False,
            "focus_role": None, "secure_input": False, **extra}


def claude(name, ts, session="A", cwd="/a", **extra):
    return normalize_claude({"hook_event_name": name, "session_id": session, "cwd": cwd, **extra}, now=ts)


class WantBackend:
    name = "fake"

    def __init__(self, want=True):
        self.want, self.states, self.asked = want, [], []
        self.values = {}  # question id -> its answer instead of want
        self.on_ask = None  # runs while the judge thinks

    def answer(self, state, questions, valid):
        self.states.append(state)
        self.asked.append([q["id"] for q in questions])
        if self.on_ask is not None:
            self.on_ask()
        return [{"id": q["id"], "value": self.values.get(q["id"], self.want), "prob": 0.9} for q in questions]


class ProactiveTest(unittest.TestCase):
    def test_companion_off_dwell_calls_no_judge_and_sends_no_nudge(self):
        self.gate = self.p.gate = Gate(enabled=True)
        self.gate.set_companion(False)
        self.run_for(DWELL + 65, CODE)
        self.assertEqual(self.backend.states, [])
        self.assertEqual(self.nudges("comment"), [])
        self.assertEqual(self.lines, [])

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.now = T0
        self.clock = lambda: self.now
        self.store = AttentionStore(Path(self.tmp.name) / "attention.sqlite",
                                    Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")), clock=lambda: self.now)
        self.addCleanup(self.store.close)
        self.gate = Gate(enabled=True, spawn=lambda f: f())
        self.gate.set_companion(True)
        self.backend, self.published, self.lines, self.busy = WantBackend(), [], [], False
        self.materials = []
        self.p = Proactive(self.store, self.gate, lambda event, data: self.published.append((event, data)),
                           lambda: self.busy, claim=self.claim, activity=lambda: None, sessions=NO_SESSIONS, log=NO_LOG,
                           judge=Judge(self.backend), clock=self.clock, monotonic=self.clock, spawn=lambda f: f())

    def claim(self, line_id, text, recheck, reason, material=None):
        """claim_line: refused while self.busy, else voiced at once; its material goes to self.materials."""
        if self.busy:
            return False
        self.lines.append((line_id, text))
        self.materials.append(material)
        self.voice(line_id)
        return True

    def voice(self, line_id):
        """What the server does when a proactive line's first clause is voiced."""
        self.voiced_at = datetime.datetime.fromtimestamp(self.now)
        self.gate.commit(self.voiced_at)
        self.p.voiced(line_id)

    def run_for(self, seconds, front, **extra):
        end = self.now + seconds
        while self.now < end:
            self.now += 1.0
            body = beat(self.now, front, **extra)
            self.store.ingest(body)
            self.p.beat(body)

    def nudges(self, kind):
        return [data for event, data in self.published if event == "nudge" and data["kind"] == kind]

    def test_no_alert_for_a_blacklisted_window(self):
        self.run_for(1, WECHAT, focus_window=DIALOG)
        self.run_for(1, {"app": "<hidden>"}, focus_window=DIALOG)
        self.assertEqual(self.nudges("alert"), [])

    def test_no_judge_for_a_blacklisted_window(self):
        self.run_for(DWELL + 5, WECHAT)
        self.assertEqual(self.backend.states, [])

    def test_local_holds_spend_no_judge_calls_and_resume_on_the_same_focus(self):
        for reason in ("meeting", "busy", "cannot_interrupt"):  # the gate's, the mouth's and the scene's holds
            with self.subTest(reason=reason):
                self.setUp()
                self.p.activity = lambda: {"activity": "reading", "can_interrupt": True,
                    "subject": "page", "focus_id": "focus", "evidence": [], "related_session_ids": [], "now": None}
                if reason == "meeting": self.gate.meeting = True
                elif reason == "busy": self.busy = True
                elif reason == "cannot_interrupt":
                    previous = self.p.activity
                    self.p.activity = lambda previous=previous: {**previous(), "can_interrupt": False}
                self.run_for(DWELL + 5, CODE)
                self.assertEqual(self.backend.states, [])
                self.assertEqual(len(self.nudges("comment")), 1, "do not emit a skipped nudge every heartbeat")
                self.gate.meeting = self.busy = False
                self.p.activity = lambda: {"activity": "reading", "can_interrupt": True,
                    "subject": "page", "focus_id": "focus", "evidence": [], "related_session_ids": [], "now": None}
                self.run_for(2, CODE)
                self.assertEqual(len(self.backend.states), 1, "opening the gate retries without changing focus")
                self.assertEqual(len(self.lines), 1)

    def judge_log(self):
        """self.p over a judge that logs to a file; a reader of that log: (asked judge ids, (judge_id, label, source)
        of each label)."""
        path = Path(self.tmp.name) / "proactive-judge.jsonl"
        self.p = Proactive(self.store, self.gate, lambda event, data: self.published.append((event, data)),
                           lambda: self.busy, claim=self.claim, activity=lambda: None, sessions=NO_SESSIONS, log=NO_LOG,
                           judge=Judge(self.backend, path, clock=lambda: self.now),
                           clock=self.clock, monotonic=self.clock, spawn=lambda f: f())

        def read():
            rows = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []
            return ([r["judge_id"] for r in rows if "feedback" not in r],
                    [(r["judge_id"], r["feedback"], r["source"]) for r in rows if "feedback" in r])
        return read

    def test_reset_drops_comment_feedback_links(self):
        read = self.judge_log()
        self.run_for(DWELL + 1, CODE)
        line_id = self.lines[0][0]
        self.p.reset_feedback()
        self.p.feedback(line_id, "useful")
        self.assertEqual(read()[1], [])

    def with_scene(self, **scene):
        """Rebuild the proactive with an activity source that answers self.scene."""
        self.scene = {"activity": "editing_code", "subject": "orbit-ledger", "focus_id": "focus:1",
                      "can_interrupt": True, "now": None, **scene}
        self.presence = "present"
        self.p = Proactive(self.store, self.gate, lambda event, data: self.published.append((event, data)),
                           lambda: self.busy, claim=self.claim, sessions=NO_SESSIONS, log=NO_LOG,
                           judge=Judge(self.backend), clock=self.clock, monotonic=self.clock, spawn=lambda f: f(),
                           activity=lambda: dict(self.scene), presence=lambda: self.presence)

    def silent(self, nudge):
        return {k: nudge[k] for k in ("speak", "line_id", "gate")}

    def test_a_focus_change_while_the_judge_thinks_drops_the_comment(self):
        self.with_scene()
        self.backend.on_ask = lambda: self.store.ingest(beat(self.now + 0.5, SAFARI))
        self.run_for(DWELL + 1, CODE)
        [nudge] = self.nudges("comment")
        self.assertEqual(self.silent(nudge), {"speak": False, "line_id": None, "gate": "focus_changed"})
        self.assertEqual(self.lines, [])
        # Control: the run is still the one asked about when the judge answers.
        self.backend.on_ask, self.published = None, []
        self.run_for(DWELL + 1, CODE)
        [nudge] = self.nudges("comment")
        self.assertEqual(self.silent(nudge)["gate"], None)
        self.assertEqual([line_id for line_id, _ in self.lines], [nudge["line_id"]])
        self.assertEqual(self.backend.states[-1]["activity"], "editing_code")

    def test_the_user_starting_to_speak_while_the_judge_thinks_drops_the_comment(self):
        self.with_scene()
        decided = []
        self.gate.on_decision = lambda *args: decided.append(args)
        self.backend.on_ask = lambda: setattr(self.gate, "user_speaking", True)
        self.run_for(DWELL + 1, CODE)
        [nudge] = self.nudges("comment")
        self.assertEqual(self.silent(nudge), {"speak": False, "line_id": None, "gate": "user_speaking"})
        self.assertEqual(self.lines, [])
        self.assertEqual([(d[1]["reason"], d[1]["waits_for"]) for d in decided], [("user_speaking", "user_speech_ends")])

    def test_the_recheck_fails_once_the_scene_may_not_be_interrupted(self):
        self.with_scene()
        claims = []
        self.p.claim = lambda line_id, text, recheck, reason, material=None: claims.append(recheck) or True
        self.run_for(DWELL + 1, CODE)
        [recheck] = claims
        self.assertTrue(recheck())
        self.scene["can_interrupt"] = False  # the user resumes typing; activity, subject and focus stay
        self.assertFalse(recheck())

    def test_one_subject_is_commented_once(self):
        self.with_scene()
        self.run_for(DWELL + 1, CODE)
        self.scene["focus_id"] = "focus:2"  # another window on the same subject
        self.run_for(DWELL + 1, SAFARI)
        self.scene.update(subject=None, focus_id="focus:3")  # no subject: the focus run names it
        self.run_for(DWELL + 1, CODE)
        self.run_for(DWELL + 1, SAFARI)
        self.assertEqual([n["gate"] for n in self.nudges("comment")], [None, "said", None, "said"])
        self.assertEqual(len(self.lines), 2)

    def test_less_dismisses_the_subject_and_raises_the_bar_of_its_category_and_useful_lowers_it(self):
        self.backend.want = False
        self.gate.admit("comment", "P2", key="p-a", subject="orbit", commit=False)
        self.voice("p-a")
        self.p.feedback("p-a", "less")
        self.p.said()
        self.assertEqual((self.p.misses, self.gate.bar("comment"), self.gate.bar("stuck")), (0, .5 + LESS_STEP, .5))
        self.assertEqual(self.gate.check("comment", subject="orbit"), "dismissed")  # not after the user's turn either
        self.gate.admit("thought", "P2", key="t1", subject="musing", commit=False)
        self.p.feedback("t1", "less", channel="thought")
        self.assertEqual((self.gate.bar("thought"), self.p.misses), (.5 + LESS_STEP, 0), "a thought answers no line")
        self.p.feedback("p-a", "useful")
        self.assertEqual(self.gate.bar("comment"), .5)

    def backed(self):
        """Proactive over a registry on the test clock: (registry, proactive)."""
        registry = Registry(epoch=1, clock=lambda: self.now)
        p = Proactive(self.store, self.gate, lambda event, data: self.published.append((event, data)),
                      lambda: self.busy, claim=self.claim, activity=lambda: None, log=NO_LOG, clock=lambda: self.now,
                      sessions=registry.snapshot)
        return registry, p

    def test_a_back_line_refused_while_she_is_hidden_is_not_said_once_she_is_shown(self):
        registry, self.p = self.backed()
        self.gate.stage = "offstage"
        registry.ingest(claude("Stop", self.now + 100))
        self.now += 1200
        self.p.back(1200.0)
        self.now += 120
        self.gate.stage = "normal"
        self.assertEqual([n["gate"] for n in self.nudges("back")], ["offstage"])
        self.assertEqual(self.lines, [])

    def test_after_a_short_absence_only_a_failed_or_waiting_session_is_said(self):
        registry, self.p = self.backed()
        registry.ingest(claude("Stop", self.now + 100))
        self.now += 300
        self.p.back(300.0)
        self.assertEqual(self.lines, [])
        registry.ingest(claude("Stop", self.now + 100))
        self.now += 1200
        self.p.back(1200.0)
        self.assertEqual(len(self.lines), 1)

    def caring(self):
        """A proactive whose claims are kept in self.claims as (line_id, text, reason)."""
        self.claims = []
        self.p = Proactive(self.store, self.gate, lambda event, data: self.published.append((event, data)),
                           lambda: self.busy, clock=self.clock, monotonic=self.clock, sessions=NO_SESSIONS, log=NO_LOG,
                           judge=Judge(self.backend), spawn=lambda f: f(), activity=lambda: None,
                           claim=lambda line_id, text, recheck, reason, material=None:
                           self.claims.append((line_id, text, reason)) or True)

    def desk(self, minutes, idle_s=4.0):
        """A heartbeat every 30 s for `minutes` minutes, without input: watching a video moves no mouse."""
        for _ in range(round(minutes * 2)):
            self.now += 30.0
            self.p.beat(beat(self.now, CODE, idle_s=idle_s))

    def test_every_30_present_minutes_the_judge_decides_a_care_line(self):
        self.caring()
        self.desk(30)  # the clock starts at the first beat: 29 min 30 s so far
        self.assertEqual(self.backend.states, [])
        self.desk(0.5)
        [state] = self.backend.states
        self.assertEqual(state, {"at_computer_min": 30, "since_break_min": None, "hour": state["hour"],
                                 "activity": None, "said_care_today": 0})
        [(line_id, text, reason)] = self.claims
        self.assertEqual([n["line_id"] for n in self.nudges("break")], [line_id])
        self.assertEqual(reason, {"code": "break", "kind": "break", "text": "已连续使用电脑 30 分钟", "minutes": 30})
        self.assertIn("break or a drink of water", text)
        self.assertNotIn("SECRET-TITLE", text)
        self.backend.want = False  # no: nothing until the next 30 minutes
        self.desk(30)
        self.assertEqual((len(self.backend.states), len(self.claims)), (2, 1))
        self.assertEqual(self.backend.states[-1]["said_care_today"], 1)
        self.backend.want = True
        self.gate.set_muted(["water"])
        self.desk(30)
        self.assertEqual(len(self.claims), 2)
        self.assertIn("do not bring up drinking water", self.claims[-1][1])
        self.gate.set_muted(["break"])  # muted: the judge is not asked
        self.desk(60)
        self.assertEqual((len(self.backend.states), len(self.claims)), (3, 2))


class StuckTest(unittest.TestCase):
    def test_companion_off_stuck_sends_no_nudge_or_retry(self):
        self.gate = self.p.gate = Gate(enabled=True)
        self.gate.set_companion(False)
        self.beats(200, typing=False)
        self.assertEqual(self.claims, [])
        self.assertEqual(self.nudges(), [])

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.now = T0
        self.clock = lambda: self.now
        self.store = AttentionStore(Path(self.tmp.name) / "attention.sqlite",
                                    Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")), clock=lambda: self.now)
        self.addCleanup(self.store.close)
        self.gate = Gate(enabled=True)
        self.gate.set_companion(True)
        self.published, self.claims = [], []
        self.scene = {"activity": "editing_code", "subject": None, "focus_id": None, "can_interrupt": True,
                      "mode": "coding", "state": "stuck", "thread": "Endfield", "blocker": "error: line 42 failed"}
        self.p = Proactive(self.store, self.gate, lambda event, data: self.published.append((event, data)),
                           lambda: False, clock=self.clock, monotonic=self.clock, sessions=NO_SESSIONS, log=NO_LOG,
                           activity=lambda: None if self.scene is None else dict(self.scene),
                           claim=lambda line_id, text, recheck, reason, material=None:
                           self.claims.append((line_id, text, reason)) or self.materials.append(material) or True)
        self.materials = []

    def beats(self, seconds, typing):
        """A heartbeat every 10 s for `seconds` seconds, user_now's typing as given (through the gate)."""
        self.gate.typing = typing
        for _ in range(round(seconds / 10)):
            self.now += 10.0
            self.p.beat(beat(self.now, CODE))

    def nudges(self):
        return [data for event, data in self.published if event == "nudge" and data["kind"] == "stuck"]

    def test_one_blocker_is_asked_once_and_another_again(self):
        self.beats(130, typing=False)
        self.beats(300, typing=True)
        self.scene["blocker"] = "error: line 57 failed"  # the same line, other numbers
        self.beats(30, typing=False)
        self.assertEqual(len(self.claims), 1)
        self.scene["blocker"] = "TypeError: x is undefined"  # a new blocker restarts the clock
        self.beats(120, typing=False)
        self.assertEqual(len(self.claims), 1)
        self.beats(10, typing=False)
        self.assertEqual(len(self.claims), 2)
        self.assertNotIn("TypeError", self.claims[1][1])

    def test_a_reset_while_the_line_is_made_asks_nothing(self):
        resets = []

        def user():
            if self.now >= T0 + 130 and not resets:
                resets.append(self.p.reset())
            return PROMPT_USER
        self.p.user = user
        self.beats(130, typing=False)
        self.assertEqual((resets, self.claims), ([None], []))


def work_event(key, state, title="检查编译结果", summary="编译失败：缺少 RenderTarget 声明"):
    return {"title": title, "summary": summary, "task_key": key, "state": state, "evidence": []}


def analysis(now, events=(), tasks=(), newest_age=20.0):
    """A committed interpreter analysis at now: tasks are (key, state), observed newest_age seconds before."""
    return {"work_events": list(events),
            "task_updates": [{"task_key": k, "title": "修复渲染编译", "objective": "恢复构建", "current_step": "检查声明",
                              "state": s, "unresolved": [], "next_steps": [], "confidence": 0.9, "evidence": [],
                              "last_observed_at": now - newest_age} for k, s in tasks],
            "batch": {"newest_observed_at": now - newest_age}}


class WorkStuckTest(unittest.TestCase):
    """A blocked work event the interpreter keeps finding asks the stuck question with the event as material."""
    setUp, beats, nudges = StuckTest.setUp, StuckTest.beats, StuckTest.nudges

    def report(self, events=(), tasks=(("render", "blocked"),), newest_age=20.0):
        self.p.interpreted(analysis(self.now, events, tasks, newest_age))

    def unstuck(self):
        """Rules see no stuck state: only the interpreter knows."""
        self.scene.update(state="unknown", blocker=None, thread=None)

    def test_a_task_blocked_before_a_long_absence_the_monotonic_clock_slept_through_asks_nothing(self):
        self.unstuck()
        self.report([work_event("render", "blocked")])
        self.report()
        self.p.back(4 * 3600.0)  # the Mac slept: elapsed seconds stood still
        self.beats(10, typing=False)
        self.assertEqual(self.claims, [])


class WorkResultTest(unittest.TestCase):
    """A result ending a task the user waited on may start one comment, through the comment judge and gate."""
    setUp, claim, voice, nudges = ProactiveTest.setUp, ProactiveTest.claim, ProactiveTest.voice, ProactiveTest.nudges

    def test_a_result_comment_held_before_a_reset_is_not_said_after_it(self):
        self.backend.on_ask = lambda: setattr(self.gate, "typing", True)
        self.p.interpreted(analysis(self.now, tasks=[("render", "waiting")]))
        self.p.interpreted(analysis(self.now, [work_event("render", "result_observed", "T", "secret summary")],
                                    [("render", "result_observed")]))
        self.backend.on_ask = None
        self.p.reset()
        self.gate.reset()
        self.gate.typing = False
        self.assertEqual((self.lines, self.materials), ([], []))

    def test_companion_off_asks_no_judge(self):
        self.gate.set_companion(False)
        self.p.interpreted(analysis(self.now, tasks=[("render", "waiting")]))
        self.p.interpreted(analysis(self.now, [work_event("render", "result_observed")], [("render", "result_observed")]))
        self.assertEqual((self.backend.states, self.lines, self.nudges("comment")), ([], [], []))


HIDDEN_NAMES = ("vault-ledger", "bank transfer", "payroll-sync", "payroll plan")


class EchoMouth(test_server.FakeMouth):
    """Says the text it is given, so what reaches the model reaches her line."""

    def stream(self, text, context):
        self.calls.append((text, context))
        yield text


class ProactiveServerTest(test_server.FeedServerCase):
    request = test_server.SayTest.request
    lines_until_final = test_server.SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        state = Path(self.tmp.name)
        self.server.attention = AttentionStore(state / "attention.sqlite", Blacklist(deny_blacklist(state / "blacklist.json")))
        self.addCleanup(self.server.attention.close)
        self.server.mouth = test_server.FakeMouth(["好久", "没动了。"])
        self.server.character_agent = test_server.KernelLines(self.server)
        self.server.gate = Gate(enabled=True)
        self.server.gate.set_companion(True)
        self.server.proactive = Proactive(self.server.attention, self.server.gate, self.server.feed.publish,
                                          self.server.busy, claim=self.server.claim_line, activity=lambda: None,
                                          sessions=self.server.registry.snapshot, log=NO_LOG,
                                          judge=Judge(WantBackend()))

    def test_the_judge_state_carries_no_raw_sensing_value(self):
        backend = WantBackend(want=False)
        self.server.proactive = Proactive(self.server.attention, self.server.gate, self.server.feed.publish,
                                          self.server.busy, claim=self.server.claim_line,
                                          sessions=self.server.registry.snapshot, log=NO_LOG, judge=Judge(backend),
                                          spawn=lambda f: f(), activity=lambda: {**self.server.activity(), "can_interrupt": True})
        now = time.time()
        for i in range(DWELL + 2):
            self.assertEqual(self.request("POST", "/context/attention",
                                          beat(now - DWELL - 1 + i, CODE, **test_server.RAW_SENSING))[0], 200)
        [state] = backend.states
        sent = json.dumps(state, ensure_ascii=False)
        for raw in test_server.RAW_SENSING_VALUES:
            self.assertNotIn(raw, sent)

    def test_meeting_mode_silences_comments_until_it_is_off(self):
        self.server.proactive = Proactive(self.server.attention, self.server.gate, self.server.feed.publish,
                                          self.server.busy, claim=self.server.claim_line, activity=lambda: None,
                                          sessions=self.server.registry.snapshot, log=NO_LOG,
                                          judge=Judge(WantBackend()), spawn=lambda f: f())
        comments = lambda: [(i["data"]["speak"], i["data"]["gate"]) for i in self.server.feed.since(0)  # noqa: E731
                            if i["event"] == "nudge" and i["data"]["kind"] == "comment"]
        self.assertEqual(self.request("PUT", "/observation/meeting", {"on": True}), (200, {"meeting": True}))
        self.assertTrue(self.request("GET", "/state")[1]["observation"]["meeting"])
        now = time.time()
        for i in range(DWELL + 2):  # a meeting pauses observation: proactive sees no beat
            self.assertEqual(self.request("POST", "/context/attention", beat(now - DWELL - 1 + i, CODE)),
                             (200, {"paused": True}))
        self.assertEqual(comments(), [])
        self.assertEqual([i for i in self.server.feed.since(0) if i["event"] == "line"], [])
        self.assertEqual(self.request("PUT", "/observation/meeting", {"on": False}), (200, {"meeting": False}))
        self.assertFalse(self.request("GET", "/state")[1]["observation"]["meeting"])
        for i in range(DWELL + 2):
            self.request("POST", "/context/attention", beat(now + 1 + i, SAFARI))
        self.assertEqual(comments(), [(True, None)])
        self.assertTrue(test_turn.wait_for(lambda: not self.server._live_lines))

    def test_two_claims_at_once_start_one_line(self):
        self.server.mouth = test_server.FakeMouth(["好久", "没动了。"], delay=0.05)
        busy = self.server.busy
        self.server.busy = lambda: (busy(), time.sleep(0.05))[0]  # both claims look before either starts
        barrier, claimed = threading.Barrier(2), []

        def claim(line_id):
            barrier.wait()
            claimed.append((line_id, self.server.claim_line(line_id, "（主动搭话）")))

        threads = [threading.Thread(target=claim, args=(f"p{i}",)) for i in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(5)
        self.assertEqual(sorted(ok for _, ok in claimed), [False, True])
        [winner] = [line_id for line_id, ok in claimed if ok]
        deadline = time.monotonic() + HANG
        while self.server._live_lines and time.monotonic() < deadline:
            time.sleep(0.01)
        lines = [i["data"] for i in self.server.feed.since(0) if i["event"] == "line"]
        self.assertEqual({line["line_id"] for line in lines}, {winner})
        self.assertFalse(any(line["cancelled"] for line in lines))
        # Idle again: the next claim starts its line.
        self.assertTrue(self.server.claim_line("p2", "（主动搭话）"))

    def away(self):
        """Three logged sessions that finished or began to wait while the user was away, the blacklist hiding titles
        with "bank" and "payroll": vault-ledger (finished) hidden by its first prompt, payroll-sync (waiting) by the
        title it kept, garden-notes (finished) shown. Proactive
        reads the sessions as main() passes them; self.claims keeps (cue, material) of each line it claims."""
        self.request("PUT", "/observation/paused", {"minutes": 0})
        self.server.attention.blacklist.path.write_text(json.dumps({**DEFAULTS, "mode": "deny"}), encoding="utf-8")
        self.server.share_agent_sessions = self.server.share_typed_text = True
        self.server.mouth = EchoMouth([])
        self.server.gate = Gate(enabled=True)
        self.server.gate.set_companion(True)
        hidden = set()
        self.server.session_logs = types.SimpleNamespace(
            running=True, title=lambda source, session_id: None, hidden=lambda *key: key in hidden,
            hide=lambda *key: hidden.add(key), start=lambda titles_allowed: None, stop=hidden.clear)
        self.server.attention.blacklist.add("title_patterns", "bank")
        log = lambda *args, **extra: test_server.ServerTest.log(self, *args, **extra)  # noqa: E731
        asks = {"hook_event_name": "PreToolUse", "tool_name": "AskUserQuestion"}
        for session, cwd, prompt, end in (("A", "/w/vault-ledger", "bank transfer", {"hook_event_name": "Stop"}),
                                          ("B", "/w/payroll-sync", "payroll plan", asks),
                                          ("C", "/w/garden-notes", "garden notes", {"hook_event_name": "Stop"})):
            self.assertTrue(log("UserPromptSubmit", session=session, cwd=cwd, prompt=prompt))
            self.assertTrue(log(end.pop("hook_event_name"), session=session, cwd=cwd, **end))
        self.assertEqual(sorted(self.server.registry.titles().values()), ["garden notes", "payroll plan"])
        self.server.attention.blacklist.add("title_patterns", "payroll")
        self.claims = []
        claim = self.server.claim_line

        def claimed(line_id, text, recheck, reason, material=None):
            self.claims.append((text, material))
            return claim(line_id, text, recheck, reason, material=material)

        self.server.proactive = Proactive(self.server.attention, self.server.gate, self.server.feed.publish,
                                          self.server.busy, claim=claimed, activity=lambda: None,
                                          sessions=lambda: named_sessions(self.server), log=NO_LOG, spawn=lambda f: f())

    def test_a_back_line_names_no_coding_session_the_blacklist_hides(self):
        self.away()
        self.server.proactive.back(1200.0)
        [(cue, _)] = self.claims
        self.assertIn('While away: "garden-notes" finished.', cue)
        self.assertTrue(test_turn.wait_for(lambda: self.server.mouth.calls and not self.server._live_lines))
        said = "".join(i["data"]["text_delta"] for i in self.server.feed.since(0) if i["event"] == "line")
        # The turn context the mouth also gets comes from the registry, not from this line.
        sent = json.dumps([self.claims, [text for text, _ in self.server.mouth.calls]], ensure_ascii=False)
        for text in (sent, said):
            self.assertIn("garden-notes", text)
            for name in HIDDEN_NAMES:
                self.assertNotIn(name, text)

    def test_a_back_line_names_no_coding_session_without_sharing_while_paused_or_unreadable_rules(self):
        unreadable = lambda: self.server.attention.blacklist.path.write_text("{", encoding="utf-8")  # noqa: E731
        for case, hide in (("sharing off", lambda: setattr(self.server, "share_agent_sessions", False)),
                           ("paused", lambda: self.request("PUT", "/observation/paused", {"minutes": 5})),
                           ("unreadable blacklist", unreadable)):
            with self.subTest(case):
                self.away()
                hide()
                self.server.proactive.back(1200.0)
                self.assertEqual(self.claims, [], "nothing to say: no session she may name, no scene before leaving")


if __name__ == "__main__":
    unittest.main()

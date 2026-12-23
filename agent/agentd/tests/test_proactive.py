import datetime
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import types
import unittest

from support import deny_blacklist, HANG, NO_LOG, NO_SESSIONS, user, user_beat

from observation.attention import AttentionStore
from observation.blacklist import DEFAULTS, Blacklist
from character.gate import Gate
from character.judge import Judge
from character.proactive import DWELL, Proactive
from daemon.named_sessions import named_sessions
import test_server
import test_turn

T0 = 1792300000.0
CODE = {"app": "Code", "bundle_id": "com.microsoft.VSCode", "pid": 11, "window_id": 2, "title": "SECRET-TITLE"}
SAFARI = {"app": "Safari", "bundle_id": "com.apple.Safari", "pid": 10, "window_id": 1, "title": "新闻"}
WECHAT = {"app": "WeChat", "bundle_id": "com.tencent.xinWeChat", "pid": 12, "window_id": 3, "title": "聊天"}


def beat(ts, front, **extra):
    return {"ts": ts, "front": front, "mouse": None, "idle_s": 0.0, "locked": False, "asleep": False,
            "secure_input": False, **extra}


class WantBackend:
    name = "fake"

    def __init__(self, want=True):
        self.want, self.states = want, []
        self.on_ask = lambda: None  # runs while the judge thinks

    def answer(self, state, questions, valid):
        self.states.append(state)
        self.on_ask()
        return [{"id": q["id"], "value": self.want, "prob": 0.9} for q in questions]


class ProactiveTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.now = T0
        self.clock = lambda: self.now
        self.store = AttentionStore(Path(self.tmp.name) / "attention.sqlite",
                                    Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")), clock=lambda: self.now)
        self.addCleanup(self.store.close)
        self.gate = Gate(enabled=True, spawn=lambda f: f())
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

    def test_with_proactive_speech_off_a_dwell_asks_no_judge(self):
        self.gate.enabled = False
        self.run_for(DWELL + 65, CODE)
        self.assertEqual(self.backend.states, [])
        self.assertEqual(self.lines, [])

    def test_no_judge_for_a_blacklisted_window(self):
        self.run_for(DWELL + 5, WECHAT)
        self.assertEqual(self.backend.states, [])

    def test_the_user_starting_to_speak_while_the_judge_thinks_drops_the_comment(self):
        self.backend.on_ask = lambda: setattr(self.gate, "user", lambda: user(user_speaking=True))
        self.run_for(DWELL + 1, CODE)
        [nudge] = self.nudges("comment")
        self.assertFalse(nudge["speak"])
        self.assertEqual(self.lines, [])


def analysis(now, state, events=()):
    """A committed interpreter analysis at now: the task "render" in state, observed 20 seconds before."""
    return {"work_events": list(events),
            "task_updates": [{"task_key": "render", "title": "修复渲染编译", "objective": "恢复构建", "current_step": "检查声明",
                              "state": state, "unresolved": [], "next_steps": [], "confidence": 0.9, "evidence": [],
                              "last_observed_at": now - 20.0}],
            "batch": {"newest_observed_at": now - 20.0}}


class WorkResultTest(unittest.TestCase):
    """A result ending a task the user waited on may start one comment, through the comment judge and gate."""
    setUp, claim, voice = ProactiveTest.setUp, ProactiveTest.claim, ProactiveTest.voice

    def test_a_result_comment_held_before_a_reset_is_not_said_after_it(self):
        self.backend.on_ask = lambda: setattr(self.gate, "user", lambda: user(user_speaking=True))
        self.p.interpreted(analysis(self.now, "waiting"))
        self.p.interpreted(analysis(self.now, "result_observed", [{"title": "T", "summary": "secret summary", "task_key": "render",
                                                                   "state": "result_observed", "evidence": []}]))
        self.assertEqual(len(self.backend.states), 1)
        self.p.reset()
        self.gate.reset()
        self.gate.user = user
        self.gate.wake("user_speech_ends")
        self.assertEqual((self.lines, self.materials), ([], []))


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

    def proactive(self, **changes):
        """The server's Proactive as main() builds it, but for changes, on this thread."""
        self.server.proactive = Proactive(self.server.attention, self.server.gate, self.server.feed.publish, self.server.busy,
                                          **{"claim": self.server.claim_line, "activity": lambda: None, "log": NO_LOG,
                                             "sessions": self.server.registry.snapshot, "spawn": lambda f: f(), **changes})

    def post(self, body):
        return self.request("POST", "/user/coarse", user_beat(body))

    def test_the_judge_state_carries_no_raw_sensing_value(self):
        backend = WantBackend(want=False)
        self.proactive(judge=Judge(backend), activity=self.server.activity)
        now = time.time()
        for i in range(DWELL + 2):
            self.assertEqual(self.post(beat(now - DWELL - 1 + i, CODE, **test_server.RAW_SENSING))[0], 200)
        [state] = backend.states
        sent = json.dumps(state, ensure_ascii=False)
        for raw in test_server.RAW_SENSING_VALUES:
            self.assertNotIn(raw, sent)

    def test_in_front_of_a_password_field_no_judge_is_asked_and_she_says_nothing_until_it_is_gone(self):
        backend = WantBackend()
        ended = {"display_session": "claude:C", "source": "claude", "project": "garden-notes", "cwd": "/w/garden-notes", "title": None,
                 "kind": "done", "ts": time.time()}
        self.proactive(judge=Judge(backend), activity=self.server.activity, sessions=lambda: {"sessions": [], "outcomes": [ended]})
        self.server.gate.spawn = lambda f: f()
        now = time.time()
        for i in range(DWELL + 2):
            self.assertEqual(self.post(beat(now - DWELL - 1 + i, CODE, idle_s=10.0, secure_input=True))[0], 200)
        self.server.proactive.back(1200.0)
        self.assertEqual((backend.states, [i for i in self.server.feed.since(0) if i["event"] == "line"]), ([], []))
        self.assertEqual(self.server.gate.diag()["waiting"], {"back": ["screen_readable"]})
        self.post(beat(now + 2, CODE, idle_s=10.0))
        self.assertTrue(test_turn.wait_for(lambda: not self.server._live_lines))
        self.assertTrue([i for i in self.server.feed.since(0) if i["event"] == "line"], "the welcome held meanwhile")

    def test_do_not_disturb_silences_comments_until_it_is_off(self):
        self.proactive(judge=Judge(WantBackend()))
        comments = lambda: [(i["data"]["speak"], i["data"]["gate"]) for i in self.server.feed.since(0)  # noqa: E731
                            if i["event"] == "nudge" and i["data"]["kind"] == "comment"]
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": True}), (200, {"quiet": True, "quiet_until": None}))
        now = time.time()
        for i in range(DWELL + 2):  # it pauses observation: proactive sees no beat
            self.assertTrue(self.post(beat(now - DWELL - 1 + i, CODE))[1]["paused"])
        self.assertEqual(comments(), [])
        self.assertEqual([i for i in self.server.feed.since(0) if i["event"] == "line"], [])
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": False}), (200, {"quiet": False, "quiet_until": None}))
        for i in range(DWELL + 2):
            self.post(beat(now + 1 + i, SAFARI))
        self.assertEqual(comments(), [(True, None)])
        self.assertTrue(test_turn.wait_for(lambda: not self.server._live_lines))

    def test_while_the_user_types_her_own_words_show_unsaid_and_a_result_is_said(self):
        self.server.speech = test_server.FakeRelay()
        for typing in (True, False):
            self.server.gate.user = lambda typing=typing: user(typing=typing)
            thought = {"id": f"t-{typing}", "text": "快好了。", "reason": "started", "session_id": None, "offer": None, "reply": None,
                       "at": datetime.datetime.now().astimezone().isoformat()}
            self.server._proactive_publish("thought", thought)
            for line_id, own in ((f"own-{typing}", True), (f"report-{typing}", False)):
                self.assertTrue(self.server.claim_line(line_id, "（主动搭话）", own=own))
                self.assertTrue(test_turn.wait_for(lambda: not self.server._live_lines))
        lines = [i["data"] for i in self.server.feed.since(0) if i["event"] == "line"]
        self.assertEqual({line["line_id"]: ("".join(part["text_delta"] for part in lines if part["line_id"] == line["line_id"]), line["speak"])
                          for line in lines},
                         {"t-True": ("快好了。", False), "own-True": ("好久没动了。", False), "report-True": ("好久没动了。", True),
                          "t-False": ("快好了。", True), "own-False": ("好久没动了。", True), "report-False": ("好久没动了。", True)})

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
        self.assertTrue(test_turn.wait_for(lambda: not self.server._live_lines, HANG))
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
        self.request("PUT", "/observation/quiet", {"on": False})
        self.server.attention.blacklist.path.write_text(json.dumps({**DEFAULTS, "mode": "deny"}), encoding="utf-8")
        self.server.share_agent_sessions = self.server.share_typed_text = True
        self.server.mouth = EchoMouth([])
        self.server.gate = Gate(enabled=True)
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

        self.proactive(claim=claimed, sessions=lambda: named_sessions(self.server))

    def test_a_back_line_names_no_coding_session_the_blacklist_hides(self):
        self.away()
        self.assertEqual(self.server.proactive.back(1200.0), ("claude:C",))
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
                           ("paused", lambda: self.request("PUT", "/observation/quiet", {"on": True})),
                           ("unreadable blacklist", unreadable)):
            with self.subTest(case):
                self.away()
                hide()
                self.server.proactive.back(1200.0)
                self.assertEqual(self.claims, [], "nothing to say: no session she may name, no scene before leaving")

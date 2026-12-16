"""Fault injection at the native boundary, with a real lease and a streaming provider."""
from pathlib import Path
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
from character.guide import Guide
from infra import plugins
from live import provider
from live.commands import Command, Lines
from live.desktop import Refused, insertion_verified, literal, resolve
from live.session import LiveSessions
from test_live_session import ScriptedSession
from tool_gateway.gateway import ToolGateway

BOUNDS = dict(x=-800, y=45, width=800, height=520)
TARGET = dict(pid=88, window_id=123, bounds=BOUNDS)


def control(identifier, role, y):
    return dict(element_id=identifier, role=role, enabled=True, actions=["AXPress"],
                bounds=dict(x=480, y=y, width=120, height=36))


class StreamParsing(unittest.TestCase):
    def test_never_dispatch_a_prefix_incomplete_or_unsupported_line(self):
        stream = Lines(41, 3, 900, 400)
        self.assertEqual(list(stream.feed('["insert","a\\n中')), [])
        self.assertEqual(list(stream.feed('文"]\n["click","Draft"]\n["unknown"]\n["key","return"]')),
                         [Command("insert", ("a\n中文",), 41, 3), Command("click", ("Draft",), 41, 3),
                          Command("invalid", (), 41, 3)])
        self.assertEqual(list(stream.feed("", final=True)), [])
        for invalid in ('I suggest ["click","Post"]', '["move",NaN,30]', '["key","cmd+cmd+s"]',
                        '["ink","a",40,[[false,2],[10,30]]]', '["fill","x"]["click","Submit"]',
                        '["click",', '["scroll",10,300,900]', '["insert","\\udfff"]', "0" * 9000):
            self.assertEqual([c.op for c in Lines(1, 1, 100, 400).feed(invalid, final=True)], ["invalid"], invalid)

    def test_repeated_identical_terminal_array_has_one_effect(self):
        results = list(Lines(1, 1, 100, 100).feed('["click","Review"]["click", "Review"]', final=True))
        self.assertEqual(results, [Command("click", ("Review",), 1, 1)])

    def test_normalized_geometry_including_secondary_screen_and_off_target(self):
        reply = next(Lines(1, 1, 1600, 1040, True).feed('["scroll",250,500,50]', final=True))
        frame = dict(width=1600, height=1040, bounds=BOUNDS, pid=88, window_id=123)
        self.assertEqual(resolve(reply, frame, {}, "scroll").params["x"], 200)
        frame["focus"] = dict(x=-340, y=100, width=200, height=200)
        with self.assertRaises(Refused):
            resolve(reply, frame, {}, "scroll")

    def test_offset_and_scale_follow_the_large_view_and_never_click_a_thumbnail(self):
        main = dict(x=-1920, y=260, width=1920, height=1080)
        frame = dict(width=2400, height=1080, screens=[main, BOUNDS], bounds=BOUNDS, pid=88, window_id=123,
                     views=[dict(x=0, y=0, width=1920, height=1080), dict(x=1920, y=390, width=480, height=300)],
                     focus=dict(x=-1820, y=300, width=1720, height=900))
        def action(x, y):
            return resolve(Command("scroll", (x, y, 4), 1, 1), frame, {}, "scroll")
        self.assertEqual(action(550, 450).params["x"], 450)
        self.assertEqual(action(550, 450).params["y"], 410)
        frame["focus"] = BOUNDS
        with self.assertRaises(Refused):
            action(2010, 512)

    def test_spoken_spelling_must_not_authorize_a_different_code(self):
        self.assertTrue(literal("REVIEW-92", "type uppercase Review, hyphen, nine, two"))
        self.assertFalse(literal("X-92", "type uppercase Review, hyphen, nine, two"))

    def test_rebuilt_editor_selection_needs_both_unchanged_context_and_new_text(self):
        def view(i, value, selection):
            return dict(focused=i, elements=[control(i, "AXTextArea", 12)],
                        tree=f"{i} text area file, Value: {value} (collapsed)", selected_text=selection)
        before = view("1", "A / old / C", "old")
        self.assertTrue(insertion_verified(before, view("2", "A / 周三 / C", None), "周三"))
        for value in ("周三", "A / 周三 / D", "A / old / C", "A / 周三周三 / C"):
            self.assertFalse(insertion_verified(before, view("2", value, None), "周三"))


class DesktopStream(unittest.TestCase):
    def setUp(self):
        self.events, self.dispatches, self.calls, self.order = [], [], [], []
        self.state = "未提交"
        self.actions = {"1": "保存草稿", "2": "发送", "3": "审核"}
        self.guide = Guide(self.publish)
        self.guide.on_change(lambda place: self.order.append("point") if place else None)
        self.client = SimpleNamespace(call=self.call, config=object(), session_id="isolated", timeout=3)
        self.controller = SimpleNamespace(tools=ToolGateway(Mock(), computer_control=lambda: self.client.config),
                                          busy=lambda: False)
        for mock in (patch.dict(plugins.resolved, computer_use=True, screen_reading=True),
                     patch("tool_gateway.desktop.ComputerControlClient", return_value=self.client),
                     patch("tool_gateway.desktop.revoke_session"),
                     patch.dict(provider.PROVIDERS, {"local": self.open})):
            mock.start()
            self.addCleanup(mock.stop)
        self.live = LiveSessions(self.guide, self.publish, lambda: True, lambda: False, lambda: "local",
                                 lambda: "zh-Hans", lambda: None, controller=lambda: self.controller)
        self.session = self.live.start()[1]["session_id"]
        self.addCleanup(self.live.stop)
        self.frame(1)
        self.revision = 0
        self.after = lambda _: {}

    def frame(self, n, bounds=BOUNDS):
        self.live.frame(n, "dGVzdA==", 1600, 1040, 123, bounds, n, .2, pid=88)

    def open(self, config):
        self.provider = ScriptedSession(config)
        return self.provider

    def publish(self, name, data):
        self.events.append((name, data))

    def call(self, method, args, **kwargs):
        self.calls.append((method, args))
        result = {}
        if method == "desktop_act":
            self.order.append("act")
            self.dispatches.append(args.get("element_id"))
            result = dict(action_id="local", verified=False)
            result.update(self.after(args))
        rows = [f"{i} button {title}" for i, title in self.actions.items()]
        rows += [f"4 static text, Value: {self.state}", f"5 static text, Value: clock-{len(self.calls)}"]
        elements = [control(i, "AXButton", int(i)*50) for i in self.actions] + [control("4","AXStaticText",240)]
        return dict(mode="full", target=TARGET, snapshot_id=str(len(self.calls)), elements=elements, tree="\n".join(rows),
                    user_inputs=0, **result)

    def request(self, text, mode="act", **extra):
        self.revision += 1
        return self.live.input(dict(phase="text", session_id=self.session, mode=mode, text=text, **extra), None)

    def emit(self, op, *args):
        self.provider.emit(Command(op, args, 1, self.revision))

    def done(self):
        self.provider.emit(provider.Say("", True, 1, self.revision))
        self.assertTrue(support.wait_for(lambda: any(e == "live.notice" and d["code"] == "ready" for e,d in self.events)))
        return "".join(d["text_delta"] for e,d in self.events if e == "line")

    def test_single_lease_points_before_dispatch_and_truthful_readback_beats_forecast(self):
        def effect(args):
            if args["element_id"] == "3":
                self.state = "已审核"
            return {}
        self.after = effect
        self.request("先点击保存草稿，再点击审核。显示「已审核」")
        self.emit("click", "保存草稿")
        self.assertTrue(support.wait_for(lambda: self.dispatches == ["1"]))
        self.emit("click", "审核")
        self.emit("say", "没有完成")
        self.emit("check", "已审核")
        self.assertIn("已审核", self.done())
        self.assertEqual(self.dispatches, ["1", "3"])
        self.assertLess(self.order.index("point"), self.order.index("act"))
        self.assertEqual(self.calls[0][1]["target"], {"pid": 88, "window_id": 123})
        self.assertEqual([e["verified"] for e in self.provider.receipts], [False, True])
        self.assertNotIn("没有完成", str(self.events))
        self.assertNotIn("clock", str(self.provider.receipts))

    def test_user_intervenes_between_steps_no_second_input(self):
        self.after = lambda _: {"user_acted": True}
        self.request("点击保存草稿，然后点击审核")
        self.emit("click", "保存草稿")
        self.emit("click", "审核")
        self.assertIn("接手", self.done())
        self.assertEqual(self.dispatches, ["1"])

    def test_lost_receipt_or_duplicate_request_never_replays(self):
        self.after = lambda _: {"error": {"code": "bridge_timeout"}}
        self.request("点击审核", request_id="one")
        self.emit("click", "审核")
        self.emit("click", "审核")
        self.done()
        self.request("点击审核", request_id="one")
        self.assertEqual(self.dispatches, ["3"])
        self.assertEqual(self.provider.texts, ["点击审核"])
        self.assertIsNone(self.provider.receipts[-1]["sent"])

    def test_ambiguous_or_negated_goals_and_guidance_do_not_write(self):
        self.actions["6"] = "审核"
        for text, mode in [("先别点，只说在哪", "act"), ("点击审核", "guide"), ("点击审核", "act")]:
            self.events.clear()
            self.request(text, mode)
            self.emit("click", "审核")
            self.done()
        self.assertFalse(self.dispatches)

    def test_takeover_retires_queued_actions_and_only_the_current_grant(self):
        self.request("点击保存草稿，然后点击审核")
        self.emit("click", "保存草稿")
        self.assertTrue(support.wait_for(lambda: any(e.get("sent") is True for e in getattr(self.provider, "receipts", []))))
        token = next(d["token"] for _, d in self.events if d.get("code") == "acting")
        interrupt = dict(phase="interrupt", session_id=self.session, mode="act", token=token)
        self.assertEqual(self.live.input(interrupt, None)[0], 200)
        self.emit("click", "审核")
        self.assertEqual(self.provider.receipts[-1], {"skipped": "user_takeover"})
        self.revision += 1
        self.request("点击审核")
        self.assertEqual(self.live.input(interrupt, None)[0], 409)
        self.emit("click", "审核")
        self.done()
        self.assertEqual(self.dispatches, ["1", "3"])

    def test_a_model_claim_alone_cannot_announce_a_completed_edit(self):
        self.request("点击保存草稿")
        self.emit("say", "保存成功")
        self.assertNotIn("保存成功", self.done())
        self.assertFalse(self.dispatches)

    def test_disabled_acting_does_not_spend_a_response_or_accept_recording(self):
        with patch.dict(plugins.resolved, computer_use=False):
            with self.assertRaises(provider.ProviderError):
                self.request("点击保存草稿")
            result = self.live.input(dict(phase="begin", mode="act", session_id=self.session), None)
            self.assertEqual(result, (409, {"error": "computer_use_off"}))
            self.assertFalse(self.provider.texts)

    def test_save_ack_survives_a_missing_observation_without_another_write(self):
        self.after = lambda _: {"readback_pending": True}
        self.request("保存，再点击审核")
        from infra.platform import SHORTCUT_MODIFIER
        self.emit("key", SHORTCUT_MODIFIER + "+s")
        self.emit("click", "审核")
        self.assertIn("还没能核实", self.done())
        self.assertEqual(self.dispatches, [None])
        self.assertEqual(self.provider.receipts[-1]["reason"], "readback_pending")
        self.assertTrue(self.provider.receipts[-1]["sent"])

    def test_a_clock_change_is_not_an_effect(self):
        self.request("点击审核")
        self.emit("click", "审核")
        self.emit("check", "提交")
        self.emit("say", "已经提交了")
        self.assertIn("还没能核实", self.done())
        self.assertEqual(self.dispatches, ["3"])
        self.assertFalse(self.provider.receipts[0]["verified"])

    def test_sensitive_act_requires_its_own_review_and_rechecks_the_target(self):
        self.request("点击发送")
        self.emit("click", "发送")
        self.assertTrue(support.wait_for(lambda: any(d.get("code")=="review" for _,d in self.events)))
        review = next(d for _,d in self.events if d.get("code")=="review")
        self.assertFalse(self.dispatches)
        confirm = dict(phase="confirm", session_id=self.session, mode="act", token="old")
        self.assertEqual(self.live.input(confirm, None)[0], 409)
        self.actions["2"] = "删除"
        confirm["token"] = review["token"]
        self.assertEqual(self.live.input(confirm, None)[0], 200)
        self.done()
        self.assertFalse(self.dispatches)

    def test_window_geometry_change_during_read_revokes_grant(self):
        started, release = threading.Event(), threading.Event()
        request = self.client.call
        def paused(*a, **kw):
            started.set()
            release.wait(2)
            return request(*a, **kw)
        self.client.call = paused
        self.request("点击审核")
        self.assertTrue(started.wait(1))
        self.emit("click", "审核")
        self.frame(2, {**BOUNDS, "x": -660})
        release.set()
        self.provider.emit(Command("click", ("审核",), 1, self.revision))
        self.assertFalse(self.dispatches)

    def test_forbidden_submission_does_not_become_a_review(self):
        self.request("点保存草稿，不要发送")
        self.emit("click", "发送")
        self.done()
        self.assertFalse(self.dispatches)
        self.assertFalse(any(d.get("code") == "review" for _, d in self.events))

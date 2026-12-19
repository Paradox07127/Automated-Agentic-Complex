"""Native socket/MCP loop and own-session wiring; no model API or real desktop input in these tests."""
import base64
import concurrent.futures
import io
import json
import os
from pathlib import Path
import queue
import re
import secrets
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import tomllib
import types
import unittest
from unittest.mock import Mock, patch

from mcp_types.version import LATEST_HANDSHAKE_VERSION

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from support import until  # noqa: E402
from sessions.approvals import ApprovalBroker
from tool_gateway.computer_use import (ACTIONS, ComputerControlConfig, ComputerControlClient, ComputerUseError, KEYS, MODIFIERS,
                                       SERVER_NAME, TOOLS, check_endpoint, control_token_path, endpoint_path, mcp_result, validate, wait_user)
from daemon.main import parse_args
from infra.platform import windows_pipe_name
from sessions.lifecycle import SessionRun
from sessions.own import CodexProcess, OwnSession, SessionManager, real_argv
from tools import computer_use_mcp

if sys.platform == "win32":
    import _winapi

PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6JXcAAAAASUVORK5CYII="
TARGET = {"bundle_id": "com.example.Editor", "pid": 1234, "window_id": 7, "generation": 2}
OBSERVE = {"target": {"bundle_id": TARGET["bundle_id"], "window_id": 7}}
# The shell's desktop_observe result after control.observe (design 2026-12-15-read-layer), without snapshot_id.
OBSERVED = {"target": {**TARGET, "bounds": {"x": 40, "y": 60, "width": 640, "height": 480}},
            "tree": "1 window Draft\n\t2 text field To = ann\n\t3 button Send", "mode": "full", "lines": 3, "truncated": False,
            "elements": [{"element_id": "1", "role": "AXWindow", "native_role": "AXWindow", "enabled": True, "actions": [],
                          "bounds": {"x": 0, "y": 0, "width": 640, "height": 480}},
                         {"element_id": "2", "role": "AXTextField", "native_role": "AXTextField", "enabled": True, "actions": [],
                          "bounds": {"x": 120, "y": 40, "width": 300, "height": 24}},
                         {"element_id": "3", "role": "AXButton", "native_role": "AXButton", "enabled": True, "actions": ["AXPress"]}],
            "focused": "2", "selected_text": "ann", "pointer": "3", "expires_in_s": 60}
SCRIPT = Path(__file__).resolve().parents[1] / "tools" / "computer_use_mcp.py"
C12_OPS = Path(__file__).resolve().parents[3] / "protocol" / "C12-platform-helper" / "ops.json"
SOCKET_DIR = None if sys.platform == "win32" else "/tmp"  # a Unix socket path must fit in 104 bytes; the default temp dir is longer


class Native:
    """The desktop endpoint in the shell's place: a Unix socket in folder, on Windows a named pipe (folder unused)."""

    def __init__(self, folder, *, token=None):
        self.requests, self.reply, self.observations = [], None, 0
        self.token = token
        self.token_file = None
        self.stopped = threading.Event()
        if sys.platform == "win32":
            self.path = f"\\\\.\\pipe\\cc-test-{os.getpid()}-{secrets.token_hex(4)}"
            self.handle = self.instance()
            self.thread = threading.Thread(target=self.run_pipe, daemon=True)
        else:
            self.path = str(Path(folder) / "desktop.sock")
            self.socket = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self.socket.bind(self.path)
            self.socket.listen()
            self.socket.settimeout(.1)
            self.thread = threading.Thread(target=self.run, daemon=True)
        if token is not None:
            self.write_token(token)
        self.config = ComputerControlConfig(self.path)
        self.thread.start()

    def write_token(self, token):
        self.token = token
        self.token_file = control_token_path(self.path)
        self.token_file.parent.mkdir(parents=True, exist_ok=True)
        self.token_file.write_text(token, encoding="utf-8")
        if sys.platform != "win32":
            os.chmod(self.token_file, 0o600)

    def answer(self, request):
        self.requests.append(request)
        if self.token is not None and not secrets.compare_digest(str(request.get("token") or ""), self.token):
            return {"id": request.get("id"),
                    "error": {"code": "unauthorized", "message": "Desktop control authentication failed", "retryable": False}}
        if self.reply is not None:
            return self.reply(request)
        if request["method"] == "desktop_observe":
            self.observations += 1
            result = {"snapshot_id": f"snap-{self.observations}", **OBSERVED}
            if request["params"].get("include_image"):
                result["image"] = {"mime_type": "image/png", "data": PNG}
            return {"id": request["id"], "result": result}
        if request["method"] == "desktop_act":
            return {"id": request["id"], "result": {"action_id": "a1", "effect": "unverifiable"}}
        if request["method"] == "desktop_verify":
            return {"id": request["id"], "result": {"effect": "confirmed", "snapshot_id": "snap-2"}}
        return {"id": request["id"], "result": {"enabled": True}}

    def run(self):
        while not self.stopped.is_set():
            try:
                connection, _ = self.socket.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with connection:
                reply = self.answer(json.loads(connection.makefile("rb").readline()))
                if reply is None:
                    time.sleep(.15)
                else:
                    try:
                        connection.sendall(json.dumps(reply).encode() + b"\n")
                    except (BrokenPipeError, ConnectionResetError):
                        pass

    def instance(self):
        # Byte mode is 0 (_winapi has no PIPE_TYPE_BYTE).
        return _winapi.CreateNamedPipe(self.path, _winapi.PIPE_ACCESS_DUPLEX, _winapi.PIPE_WAIT,
                                       _winapi.PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, _winapi.NULL)

    def run_pipe(self):
        while True:
            try:
                _winapi.ConnectNamedPipe(self.handle, False)
            except OSError as error:
                if error.winerror != _winapi.ERROR_PIPE_CONNECTED:
                    raise
            if self.stopped.is_set():
                _winapi.CloseHandle(self.handle)
                return
            # The next instance listens before this one closes: a client never finds the pipe name absent.
            connection, self.handle = self.handle, self.instance()
            try:
                data = b""
                while b"\n" not in data:
                    data += _winapi.ReadFile(connection, 65536)[0]
                reply = self.answer(json.loads(data.split(b"\n", 1)[0]))
                if reply is None:
                    time.sleep(.15)
                else:
                    _winapi.WriteFile(connection, json.dumps(reply).encode() + b"\n")
            except OSError:
                pass
            finally:
                _winapi.CloseHandle(connection)

    def close(self):
        self.stopped.set()
        if self.token_file is not None:
            try:
                self.token_file.unlink(missing_ok=True)
            except OSError:
                pass
        if sys.platform == "win32":
            # Wakes run_pipe's blocking ConnectNamedPipe.
            try:
                _winapi.CloseHandle(_winapi.CreateFile(self.path, _winapi.GENERIC_READ | _winapi.GENERIC_WRITE, 0,
                                                       _winapi.NULL, _winapi.OPEN_EXISTING, 0, _winapi.NULL))
            except OSError:
                pass
        else:
            self.socket.close()
        self.thread.join(1)


class ComputerControlGrantTest(unittest.TestCase):
    def setUp(self):
        self.requests = []
        self.code = None
        if sys.platform == "win32":
            # infra.platform.posix, patched below, is not the transport on Windows; a pipe of this test answers instead.
            native = Native(None)
            native.reply = self.answer
            self.addCleanup(native.close)
            self.client = ComputerControlClient(native.config, "own:test", allow_control=True)
            return
        self.client = ComputerControlClient(ComputerControlConfig("/fake/control.sock"),
                                            "own:test", allow_control=True)
        self.connection = Mock()
        self.connection.__enter__ = Mock(return_value=self.connection)
        self.connection.__exit__ = Mock(return_value=False)
        def send(payload):
            self.connection.recv.return_value = json.dumps(self.answer(json.loads(payload))).encode() + b"\n"
        self.connection.sendall.side_effect = send
        for replacement in (patch("infra.platform.posix.os.lstat", return_value=types.SimpleNamespace(st_mode=stat.S_IFSOCK, st_uid=os.getuid())),
                            patch("infra.platform.posix.socket.socket", return_value=self.connection)):
            replacement.start()
            self.addCleanup(replacement.stop)

    def answer(self, request):
        self.requests.append(request)
        if self.code:
            return {"id": request["id"], "error": {"code": self.code, "message": "Grant this action in Companion"}}
        return {"id": request["id"], "result": {"snapshot_id": "s", "target": TARGET, "expires_in_s": 60}}

    def test_act_refusals_reach_the_model_as_companion_gave_them(self):
        for code in ("target_changed", "stopped", "disabled"):
            self.client.call("desktop_observe", OBSERVE)
            self.code = code
            with self.assertRaises(ComputerUseError) as error:
                self.client.call("desktop_act", {"snapshot_id": "s", "action": "scroll", "x": 1, "y": 2, "delta_y": 1})
            self.assertEqual(error.exception.code, code)
            self.assertEqual(self.client.snapshots, {})
            self.code = None
        self.assertEqual(len(self.requests), 6)

    def test_more_than_twenty_acts_are_sent_without_asking_again(self):
        for _ in range(25):
            self.client.call("desktop_observe", OBSERVE)
            self.client.call("desktop_act", {"snapshot_id": "s", "action": "click", "x": 1, "y": 2})
        self.assertEqual(len(self.requests), 50)


class ComputerUseTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="cc-", dir=SOCKET_DIR)
        self.native = Native(self.tmp.name)
        self.client = ComputerControlClient(self.native.config, "own:test", allow_control=True)

    def tearDown(self):
        self.native.close()
        self.tmp.cleanup()

    def test_release_reaches_native_and_clears_snapshots(self):
        self.client.call("desktop_observe", OBSERVE)
        self.client.call("desktop_release", {})
        self.assertEqual(self.native.requests[-1]["method"], "desktop_release")
        self.assertEqual(self.client.snapshots, {})
        self.assertNotIn("desktop_release", [t["name"] for t in TOOLS], "agentd's own release is not offered to the model")
        with self.assertRaises(ComputerUseError):
            self.client.call("desktop_release", {"x": 1})

    def test_agentds_own_observe_flags_reach_the_shell_and_the_snapshot_keeps_its_count_of_the_users_inputs(self):
        self.native.reply = lambda request: {"id": request["id"], "result": {"snapshot_id": "snap-1", **OBSERVED, "user_inputs": 4}}
        self.client.call("desktop_observe", {**OBSERVE, "fresh": True, "watch_input": True})
        self.assertEqual(self.native.requests[-1]["params"], {**OBSERVE, "fresh": True, "watch_input": True})
        self.assertEqual(self.client.snapshots["snap-1"]["user_inputs"], 4)
        self.assertEqual(self.client.snapshots["snap-1"]["flags"], {}, "a read the act's user_acted path repeats asks for neither")
        self.native.reply = None
        self.client.call("desktop_observe", OBSERVE)
        self.assertIsNone(self.client.snapshots["snap-1"]["user_inputs"], "the shell gave no count")
        for flag in ("fresh", "watch_input"):
            self.assertNotIn(flag, next(t for t in TOOLS if t["name"] == "desktop_observe")["inputSchema"]["properties"])
            with self.subTest(flag=flag), self.assertRaises(ComputerUseError):
                self.client.call("desktop_observe", {**OBSERVE, flag: "yes"})

    def test_observe_act_verify_loop_pins_session_and_snapshot(self):
        observed = self.client.call("desktop_observe", OBSERVE)
        self.assertEqual(observed["target"], OBSERVED["target"])
        action = self.client.call("desktop_act", {"snapshot_id": "snap-1", "action": "set_value", "element_id": "2", "text": "draft"})
        self.assertEqual(action["effect"], "unverifiable", "accepted action is not proof of effect")
        self.assertEqual(self.client.snapshots, {}, "actions consume prior observations")
        self.client.call("desktop_observe", OBSERVE)
        verified = self.client.call("desktop_verify", {"snapshot_id": "snap-2", "element_id": "2", "expected_value": "draft"})
        self.assertEqual(verified["effect"], "confirmed")
        self.assertTrue(all(r["session_id"] == "own:test" and "token" not in r for r in self.native.requests))
        self.client.call("desktop_cancel", {})
        self.assertEqual(self.client.snapshots, {})

    def test_model_reads_the_tree_without_places_or_the_element_table(self):
        expected = ("app com.example.Editor | window 7 | snapshot snap-1 | focused 2 | pointer 3 | truncated no | diff no\n"
                    "1 window Draft\n\t2 text field To = ann\n\t3 button Send\nselected text: \"ann\"")
        reply = mcp_result(self.client.call("desktop_observe", OBSERVE))
        self.assertEqual(reply, {"content": [{"type": "text", "text": expected}], "isError": False})
        from tool_gateway.desktop import DesktopLeases
        from tool_gateway.gateway import SessionKey
        leases = DesktopLeases(lambda: object(), lambda: None, lambda *args: None)
        with patch("tool_gateway.desktop.ComputerControlClient") as client:
            client.return_value.call.return_value = {"snapshot_id": "snap-1", **OBSERVED}
            character = leases.call(SessionKey("character", "run", None), "desktop_observe", OBSERVE)
        self.assertEqual(character, {"content": [{"type": "text", "text": expected}]})
        for shown in (json.dumps(reply), json.dumps(character)):
            self.assertNotIn("elements", shown)
            self.assertNotIn("bounds", shown)
            self.assertLessEqual(set(re.findall(r"\d+", shown)), {"1", "2", "3", "7"}, "no place reaches the model")

    def test_click_and_scroll_at_an_element_send_its_center(self):
        self.client.call("desktop_observe", OBSERVE)
        self.client.call("desktop_act", {"snapshot_id": "snap-1", "action": "click", "element_id": "2"})
        self.assertEqual(self.native.requests[-1]["params"], {"snapshot_id": "snap-1", "action": "click", "x": 270, "y": 52})
        self.client.call("desktop_observe", OBSERVE)
        self.client.call("desktop_act", {"snapshot_id": "snap-2", "action": "scroll", "element_id": "1", "delta_y": -40})
        self.assertEqual(self.native.requests[-1]["params"],
                         {"snapshot_id": "snap-2", "action": "scroll", "x": 320, "y": 240, "delta_y": -40})
        self.client.call("desktop_observe", OBSERVE)
        self.client.call("desktop_act", {"snapshot_id": "snap-3", "action": "click", "x": 5, "y": 6})
        self.assertEqual(self.native.requests[-1]["params"], {"snapshot_id": "snap-3", "action": "click", "x": 5, "y": 6})

    def test_click_needs_a_point_or_an_element_with_a_place_in_the_snapshot(self):
        self.client.call("desktop_observe", OBSERVE)
        for params in ({"element_id": "9"}, {"element_id": "3"}, {}, {"x": 1}):
            with self.subTest(params=params), self.assertRaises(ComputerUseError) as error:
                self.client.call("desktop_act", {"snapshot_id": "snap-1", "action": "click", **params})
            self.assertEqual(error.exception.code, "invalid_arguments")
        self.assertEqual([r["method"] for r in self.native.requests], ["desktop_observe"])
        self.assertIn("snap-1", self.client.snapshots, "a refused act consumes nothing")

    def test_the_new_actions_go_to_companion_with_an_element_s_center_for_a_point(self):
        sent = [({"action": "right_click", "element_id": "2"}, {"action": "right_click", "x": 270, "y": 52}),
                ({"action": "double_click", "x": 5, "y": 6}, {"action": "double_click", "x": 5, "y": 6}),
                ({"action": "drag", "element_id": "2", "to_x": 400, "to_y": 300},
                 {"action": "drag", "x": 270, "y": 52, "to_x": 400, "to_y": 300}),
                ({"action": "drag", "x": 1, "y": 2, "to_x": 3, "to_y": 4}, {"action": "drag", "x": 1, "y": 2, "to_x": 3, "to_y": 4}),
                ({"action": "key", "key": "s", "modifiers": ["cmd"]}, {"action": "key", "key": "s", "modifiers": ["cmd"]}),
                ({"action": "key", "key": "return", "element_id": "3"}, {"action": "key", "key": "return", "element_id": "3"}),
                ({"action": "select", "element_id": "2", "start": 0, "length": 3},
                 {"action": "select", "element_id": "2", "start": 0, "length": 3}),
                ({"action": "select", "element_id": "2", "text": "ann"}, {"action": "select", "element_id": "2", "text": "ann"}),
                ({"action": "insert_text", "text": "bread"}, {"action": "insert_text", "text": "bread"})]
        for asked, wanted in sent:
            with self.subTest(asked=asked):
                self.client.call("desktop_observe", OBSERVE)
                snapshot = list(self.client.snapshots)[-1]
                self.client.call("desktop_act", {"snapshot_id": snapshot, **asked})
                self.assertEqual(self.native.requests[-1]["params"], {"snapshot_id": snapshot, **wanted})

    def test_snapshot_table_keeps_the_newest_16_with_places_for_agentd(self):
        for _ in range(17):
            self.client.call("desktop_observe", OBSERVE)
        self.assertEqual(list(self.client.snapshots), [f"snap-{n}" for n in range(2, 18)])
        self.assertIsNone(self.client.element_rect("snap-1", "2"))
        self.assertEqual(self.client.element_rect("snap-17", "2"),
                         ({"x": 120, "y": 40, "width": 300, "height": 24}, OBSERVED["target"]))
        self.assertIsNone(self.client.element_rect("snap-17", "3"), "a control without a place")
        self.assertIsNone(self.client.element_rect("snap-17", "9"))
        self.assertEqual(self.client.snapshots["snap-17"]["elements"]["3"],
                         {"bounds": None, "actions": ["AXPress"], "role": "AXButton", "enabled": True})

    def test_a_snapshot_a_later_read_of_its_window_replaced_or_that_expired_has_no_place_and_cannot_be_waited_on(self):
        self.client.call("desktop_observe", OBSERVE)
        self.client.call("desktop_observe", OBSERVE)
        self.assertIsNone(self.client.element_rect("snap-1", "2"), "the shell diffs and acts on the newer read")
        with self.assertRaises(ComputerUseError) as error:
            wait_user(self.client, {"snapshot_id": "snap-1", "element_id": "2", "timeout_s": 1}, queue.Queue(), is_current=lambda: True)
        self.assertEqual((error.exception.code, len(self.native.requests)), ("stale_snapshot", 2))
        other = {**OBSERVED["target"], "window_id": 8}
        self.native.reply = lambda r: {"id": r["id"], "result": {"snapshot_id": "snap-8", **OBSERVED, "target": other}}
        self.client.call("desktop_observe", {"target": {"pid": 1234, "window_id": 8}})
        self.assertIsNotNone(self.client.element_rect("snap-2", "2"), "a read of another window replaces nothing")
        self.native.reply = lambda r: {"id": r["id"], "result": {"snapshot_id": "snap-9", **OBSERVED, "expires_in_s": 0}}
        self.client.call("desktop_observe", OBSERVE)
        self.assertIsNone(self.client.element_rect("snap-9", "2"), "expired")
        with self.assertRaises(ComputerUseError) as error:
            wait_user(self.client, {"snapshot_id": "snap-9", "element_id": "2", "timeout_s": 1}, queue.Queue(), is_current=lambda: True)
        self.assertEqual(error.exception.code, "stale_snapshot")
        self.native.reply = lambda r: {"id": r["id"], "result": {"snapshot_id": "snap-10", **{
            k: v for k, v in OBSERVED.items() if k != "expires_in_s"}}}
        with self.assertRaises(ComputerUseError) as error:
            self.client.call("desktop_observe", OBSERVE)
        self.assertEqual(error.exception.code, "bridge_protocol", "a snapshot whose life the shell does not say")

    def test_status_discovery_is_scoped_to_one_explicit_app(self):
        self.client.call("desktop_status", {"target": {"bundle_id": "com.example.Editor"}})
        self.assertEqual(self.native.requests[0]["params"], {"target": {"bundle_id": "com.example.Editor"}})
        with self.assertRaises(ComputerUseError):
            self.client.call("desktop_status", {"target": {}})
        self.assertEqual(len(self.native.requests), 1)

    def test_no_request_asks_companion_to_wait_for_the_user(self):
        client = ComputerControlClient(self.native.config, "own:plain", allow_control=True)
        client.call("desktop_observe", OBSERVE)
        client.call("desktop_act", {"snapshot_id": "snap-1", "action": "press", "element_id": "2"})
        self.assertEqual([set(r) - {"id", "method", "params", "session_id"} for r in self.native.requests], [set(), set()])

    def act_reply(self, extra):
        """The native side: desktop_observe as usual; desktop_act answers extra when it is an error, else
        {action_id, effect, verified, target, **extra}."""
        def reply(request):
            if request["method"] == "desktop_observe":
                self.native.observations += 1
                return {"id": request["id"], "result": {"snapshot_id": f"snap-{self.native.observations}", **OBSERVED}}
            if "error" in extra:
                return {"id": request["id"], **extra}
            return {"id": request["id"], "result": {"action_id": "a1", "effect": "unverifiable", "verified": False,
                                                    "target": OBSERVED["target"], **extra}}
        self.native.reply = reply

    def test_an_act_returns_the_settled_window_and_its_snapshot_seeds_the_next_act(self):
        self.act_reply({"snapshot_id": "snap-9", "tree": "~\t2 text field To = draft", "mode": "diff", "lines": 3,
                        "truncated": False, "elements": OBSERVED["elements"], "focused": "2", "selected_text": None, "pointer": "3",
                        "expires_in_s": 60})
        self.client.call("desktop_observe", {**OBSERVE, "include_text": True})
        action = self.client.call("desktop_act", {"snapshot_id": "snap-1", "action": "set_value", "element_id": "2", "text": "draft"})
        self.assertEqual((action["snapshot_id"], action["effect"], "user_acted" in action), ("snap-9", "unverifiable", False))
        self.assertEqual(list(self.client.snapshots), ["snap-9"])
        self.assertEqual([r["method"] for r in self.native.requests], ["desktop_observe", "desktop_act"], "no observe after the act")
        self.client.call("desktop_act", {"snapshot_id": "snap-9", "action": "click", "element_id": "2"})
        self.assertEqual(self.native.requests[-1]["params"], {"snapshot_id": "snap-9", "action": "click", "x": 270, "y": 52})
        self.assertEqual(mcp_result(action)["content"][0]["text"],
                         "effect unverifiable\napp com.example.Editor | window 7 | snapshot snap-9 | focused 2 | pointer 3 | "
                         "truncated no | diff yes\n~\t2 text field To = draft")

    def test_the_user_s_own_input_comes_back_as_user_acted_with_the_window_read_again_as_it_was_observed(self):
        for extra, effect in (({"error": {"code": "user_paused", "message": "The user used the keyboard or mouse"}}, None),
                              ({"user_acted": True}, "unverifiable")):
            with self.subTest(extra=extra):
                self.native.requests.clear()
                self.act_reply(extra)
                self.client.call("desktop_observe", {**OBSERVE, "include_text": True})
                observed = list(self.client.snapshots)[-1]
                action = self.client.call("desktop_act", {"snapshot_id": observed, "action": "press", "element_id": "3"})
                self.assertEqual([r["method"] for r in self.native.requests], ["desktop_observe", "desktop_act", "desktop_observe"])
                self.assertEqual(self.native.requests[-1]["params"], {"target": {"pid": 1234, "window_id": 7}, "include_text": True})
                self.assertIs(action["user_acted"], True)
                self.assertEqual(action.get("effect"), effect)
                self.assertEqual((action["tree"], list(self.client.snapshots)), (OBSERVED["tree"], [action["snapshot_id"]]))
                text = mcp_result(action)["content"][0]["text"]
                self.assertIn("user_acted yes: The user just used their own mouse or keyboard", text)
                self.assertTrue(text.endswith(OBSERVED["tree"] + "\nselected text: \"ann\""))

    def test_a_refusal_the_shell_made_before_any_input_carries_dispatched_false(self):
        for code in ("user_typing", "user_paused"):
            for sent in (False, None):
                with self.subTest(code=code, sent=sent):
                    self.act_reply({"error": {"code": code, "message": "x", **({"dispatched": sent} if sent is False else {})}})
                    self.client.call("desktop_observe", OBSERVE)
                    act = {"snapshot_id": list(self.client.snapshots)[-1], "action": "press", "element_id": "3"}
                    if code == "user_paused":
                        self.assertEqual(self.client.call("desktop_act", act).get("dispatched"), sent)
                        continue
                    with self.assertRaises(ComputerUseError) as error:
                        self.client.call("desktop_act", act)
                    self.assertEqual((error.exception.code, error.exception.dispatched), (code, sent))

    def test_a_read_after_the_user_s_input_that_is_refused_gives_its_refusal(self):
        self.client.call("desktop_observe", OBSERVE)
        self.native.reply = lambda r: {"id": r["id"], "error": {"code": "user_paused" if r["method"] == "desktop_act" else "stopped",
                                                                  "message": "x"}}
        with self.assertRaises(ComputerUseError) as error:
            self.client.call("desktop_act", {"snapshot_id": "snap-1", "action": "press", "element_id": "3"})
        self.assertEqual(error.exception.code, "stopped")
        self.assertEqual(self.client.snapshots, {})

    def test_observation_of_another_window_cannot_seed_an_action(self):
        self.native.reply = lambda r: {"id": r["id"], "result": {"snapshot_id": "wrong", "target": {**TARGET, "window_id": 8}}}
        with self.assertRaises(ComputerUseError) as error:
            self.client.call("desktop_observe", OBSERVE)
        self.assertEqual(error.exception.code, "target_changed")
        self.assertEqual(self.client.snapshots, {})

    def test_denial_is_structured_and_never_retried(self):
        self.native.reply = lambda r: {"id": r["id"], "error": {"code": "disabled", "message": "Turn it on in Settings"}}
        with self.assertRaises(ComputerUseError) as error:
            self.client.call("desktop_observe", OBSERVE)
        self.assertEqual(error.exception.code, "disabled")
        self.assertEqual(len(self.native.requests), 1)
        self.assertEqual(self.client.snapshots, {})

    def test_read_only_or_unobserved_actions_never_reach_native(self):
        readonly = ComputerControlClient(self.native.config, "own:read")
        for client, code in ((readonly, "task_read_only"), (self.client, "unknown_snapshot")):
            with self.assertRaises(ComputerUseError) as error:
                client.call("desktop_act", {"snapshot_id": "guessed", "action": "press", "element_id": "2"})
            self.assertEqual(error.exception.code, code)
        self.assertEqual(self.native.requests, [])

    def test_only_closed_actions_and_bounded_inputs_are_accepted(self):
        cases = [("desktop_observe", {"target": {"pid": True}}),
                 ("desktop_observe", {"target": {"pid": 2147483648}}),
                 ("desktop_observe", {"target": {"pid": 2, "window_id": 4294967296}}),
                 ("desktop_act", {"snapshot_id": "s", "action": "scroll", "x": 1, "y": 2, "delta_y": 1.5}),
                 ("desktop_act", {"snapshot_id": "s", "action": "scroll", "x": 1, "y": 2, "delta_y": True}),
                 ("desktop_act", {"snapshot_id": "s", "action": "shell", "text": "rm -rf /"}),
                 ("desktop_act", {"snapshot_id": "s", "action": "type", "text": "a" * 4001}),
                 ("desktop_act", {"snapshot_id": "s", "action": "click", "x": float("nan"), "y": 0}),
                 ("desktop_status", {"session_id": "other"}), ("desktop_observe", {"target": {"bundle_id": "app"}, "shell": "x"})]
        for method, params in cases:
            with self.subTest(method=method), self.assertRaises(ComputerUseError):
                self.client.call(method, params)
        self.assertEqual(self.native.requests, [])

    def test_timeout_and_wrong_response_identity_fail_closed(self):
        self.native.reply = lambda r: {"id": "other", "result": {}}
        with self.assertRaises(ComputerUseError) as error:
            self.client.call("desktop_status", {})
        self.assertEqual(error.exception.code, "bridge_protocol")
        self.native.reply = lambda r: None
        self.client.timeout = .03
        with self.assertRaises(ComputerUseError) as error:
            self.client.call("desktop_status", {})
        self.assertEqual(error.exception.code, "bridge_timeout")

    def test_images_are_mcp_image_blocks_and_absent_from_text(self):
        result = mcp_result({"target": TARGET, "image": {"data": PNG, "mime_type": "image/png"}})
        self.assertEqual(result["content"][1], {"type": "image", "data": PNG, "mimeType": "image/png"})
        self.assertNotIn(PNG, result["content"][0]["text"])
        self.assertNotIn("image", result["structuredContent"])
        with self.assertRaises(ComputerUseError):
            mcp_result({"image": {"mime_type": "image/png", "data": base64.b64encode(b"not png").decode()}})

    def test_real_mcp_stdio_process_routes_tools_and_emits_images(self):
        server = self.native.config.server("own:stdio", "workspace_write")
        requests = [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}},
                    {"jsonrpc": "2.0", "method": "notifications/initialized"},
                    {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
                    {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "desktop_observe", "arguments": {**OBSERVE, "include_image": True}}},
                    {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "desktop_act", "arguments": {"snapshot_id": "snap-1", "action": "press", "element_id": "2"}}},
                    {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "desktop_observe", "arguments": OBSERVE}},
                    {"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "desktop_verify", "arguments": {"snapshot_id": "snap-2", "element_id": "2", "expected_value": "draft"}}}]
        process = subprocess.run([server["command"], *server["args"]], input="".join(json.dumps(r) + "\n" for r in requests),
                                 capture_output=True, text=True, timeout=5, encoding="utf-8")
        self.assertEqual(process.returncode, 0, process.stderr)
        replies = [json.loads(line) for line in process.stdout.splitlines()]
        self.assertEqual([r["id"] for r in replies], [1, 2, 3, 4, 5, 6])
        self.assertEqual({t["name"] for t in replies[1]["result"]["tools"]}, {t["name"] for t in TOOLS})
        self.assertEqual(replies[2]["result"]["content"][1]["type"], "image")
        self.assertEqual(replies[-1]["result"]["structuredContent"]["effect"], "confirmed")
        self.assertNotIn("native-secret", process.stdout + process.stderr)



class ActionShapeTest(unittest.TestCase):
    def test_the_new_actions_need_their_own_fields(self):
        for params in ({"action": "key"}, {"action": "key", "key": "enter"}, {"action": "key", "key": "a", "modifiers": ["win"]},
                       {"action": "key", "key": "a", "modifiers": ["cmd", "cmd"]}, {"action": "key", "key": "a", "modifiers": "cmd"},
                       {"action": "right_click"}, {"action": "double_click", "x": 1},
                       {"action": "drag", "x": 1, "y": 2}, {"action": "drag", "to_x": 1, "to_y": 2},
                       {"action": "drag", "x": 1, "y": 2, "to_x": float("inf"), "to_y": 2},
                       {"action": "select", "element_id": "2"}, {"action": "select", "text": "ann"},
                       {"action": "select", "element_id": "2", "text": "ann", "start": 0, "length": 1},
                       {"action": "select", "element_id": "2", "start": 0}, {"action": "select", "element_id": "2", "start": -1, "length": 1},
                       {"action": "select", "element_id": "2", "start": 0, "length": True}, {"action": "select", "element_id": "2", "text": ""},
                       {"action": "insert_text"}, {"action": "insert_text", "text": ""}):
            with self.subTest(params=params), self.assertRaises(ComputerUseError) as error:
                validate("desktop_act", {"snapshot_id": "s", **params})
            self.assertEqual(error.exception.code, "invalid_arguments")

    def test_the_actions_keys_and_modifiers_are_control_acts(self):
        act = json.loads(C12_OPS.read_text(encoding="utf-8"))["ops"]["control.act"]
        def choices(kind):
            return re.search(r"enum\(([^)]*)\)", kind).group(1).split("|")
        self.assertEqual(sorted(ACTIONS), sorted(choices(act["params"]["action"])))
        self.assertEqual(sorted(KEYS), sorted(choices(act["params_optional"]["key"])))
        self.assertEqual(sorted(MODIFIERS), sorted(choices(act["params_optional"]["modifiers"])))
        schema = next(t for t in TOOLS if t["name"] == "desktop_act")["inputSchema"]["properties"]
        self.assertEqual(schema["action"]["enum"], list(ACTIONS))
        self.assertEqual((schema["key"]["enum"], schema["modifiers"]["items"]["enum"]), (list(KEYS), list(MODIFIERS)))


class McpInitializeTest(unittest.TestCase):
    def test_initialize_answers_a_supported_version_and_never_echoes_an_unknown_one(self):
        def answer(requested):
            output = io.StringIO()
            computer_use_mcp.serve(None, io.BytesIO(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                                                                "params": {"protocolVersion": requested}}).encode() + b"\n"),
                                   output)
            return json.loads(output.getvalue())["result"]["protocolVersion"]

        self.assertEqual([answer("2025-03-26"), answer("1999-01-01")], ["2025-03-26", LATEST_HANDSHAKE_VERSION])

class EndpointNameTest(unittest.TestCase):
    def test_windows_endpoint_is_a_named_pipe_name_and_nothing_else(self):
        self.assertTrue(windows_pipe_name("\\\\.\\pipe\\agentic-complex-0123abcd-control"))
        self.assertTrue(windows_pipe_name("\\\\.\\PIPE\\x"))
        for name in ("", "C:\\Users\\me\\run\\computer-control.sock", "/tmp/cc/desktop.sock", "\\\\.\\pipe\\",
                     "\\\\.\\pipe\\a\\b", "\\\\server\\pipe\\x", "\\\\?\\pipe\\x", "\\\\.\\pipe\\" + "x" * 248, "\\\\.\\pipe\\a\0b"):
            with self.subTest(name=name):
                self.assertFalse(windows_pipe_name(name))

    def test_an_endpoint_of_another_kind_is_bridge_unavailable(self):
        with patch("tool_gateway.computer_use.private_ipc_endpoint", return_value=False), \
                self.assertRaises(ComputerUseError) as error:
            check_endpoint("\\\\.\\pipe\\x")
        self.assertEqual(error.exception.code, "bridge_unavailable")


class Pipe:
    """A named pipe of this test in the helper's place, for one connection: reply(request) is written back, b"" closes
    without a reply, None waits until close()."""

    def __init__(self, reply):
        self.name = f"\\\\.\\pipe\\cc-test-{os.getpid()}-{secrets.token_hex(4)}"
        self.reply, self.requests, self.stopped = reply, [], threading.Event()
        # Byte mode is 0 (_winapi has no PIPE_TYPE_BYTE).
        self.handle = _winapi.CreateNamedPipe(self.name, _winapi.PIPE_ACCESS_DUPLEX, _winapi.PIPE_WAIT, 1, 65536, 65536,
                                              0, _winapi.NULL)
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def run(self):
        try:
            _winapi.ConnectNamedPipe(self.handle, False)
        except OSError as error:
            if error.winerror != _winapi.ERROR_PIPE_CONNECTED:
                raise
        data = b""
        while b"\n" not in data:
            data += _winapi.ReadFile(self.handle, 65536)[0]
        request = json.loads(data.split(b"\n", 1)[0])
        self.requests.append(request)
        reply = self.reply(request)
        if reply is None:
            self.stopped.wait(5)
        elif reply:
            _winapi.WriteFile(self.handle, reply)
        _winapi.CloseHandle(self.handle)

    def close(self):
        self.stopped.set()
        self.thread.join(5)


@unittest.skipUnless(sys.platform == "win32", "the desktop endpoint is a named pipe on Windows only")
class PipeClientTest(unittest.TestCase):
    def call(self, reply, timeout=5):
        pipe = Pipe(reply)
        try:
            client = ComputerControlClient(ComputerControlConfig(pipe.name), "own:test", timeout=timeout)
            return client.call("desktop_status", {}), pipe.requests
        finally:
            pipe.close()

    def test_request_and_reply_go_over_the_pipe(self):
        result, requests = self.call(lambda r: json.dumps({"id": r["id"], "result": {"enabled": True}}).encode() + b"\n")
        self.assertEqual(result, {"enabled": True})
        self.assertEqual({k: v for k, v in requests[0].items() if k != "id"},
                         {"method": "desktop_status", "params": {}, "session_id": "own:test"})

    def test_helper_errors_timeouts_and_hang_ups_are_tool_errors(self):
        unsupported = {"code": "native_error", "message": "桌面工具未能完成"}
        for reply, timeout, code in [(lambda r: json.dumps({"id": r["id"], "error": unsupported}).encode() + b"\n", 5, "native_error"),
                                     (lambda r: None, .3, "bridge_timeout"), (lambda r: b"", 5, "bridge_protocol")]:
            with self.subTest(code=code), self.assertRaises(ComputerUseError) as error:
                self.call(reply, timeout)
            self.assertEqual(error.exception.code, code)

    def test_no_pipe_is_bridge_unavailable(self):
        client = ComputerControlClient(ComputerControlConfig(f"\\\\.\\pipe\\cc-absent-{secrets.token_hex(4)}"), "own:test")
        with self.assertRaises(ComputerUseError) as error:
            client.call("desktop_status", {})
        self.assertEqual(error.exception.code, "bridge_unavailable")

    def test_endpoint_path_keeps_absent_and_listening_pipe_names(self):
        name = f"\\\\.\\pipe\\cc-resolve-{secrets.token_hex(4)}"
        self.assertEqual(endpoint_path(name), name)
        handle = _winapi.CreateNamedPipe(name, _winapi.PIPE_ACCESS_DUPLEX, _winapi.PIPE_WAIT, 1, 4096, 4096, 0, _winapi.NULL)
        try:
            self.assertEqual(endpoint_path(name), name)
        finally:
            _winapi.CloseHandle(handle)


class OwnComputerWiringTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="cw-", dir=SOCKET_DIR)
        self.config = ComputerControlConfig("/tmp/desktop.sock")
        self.manager = SessionManager(ApprovalBroker(), lambda *_: None, Path(self.tmp.name), "http://localhost", "hook", 30,
                                      computer_control=self.config)

    def tearDown(self):
        self.manager.close()
        self.tmp.cleanup()

    def test_optional_scoped_mcp_config_preserves_modes_and_contains_no_approval_bypass(self):
        for target in ("codex", "claude"):
            session = OwnSession(target, self.tmp.name, "task", "workspace_write")
            original = real_argv(target, str(self.manager.settings_paths[session.mode]), mode=session.mode)
            args = self.manager.process_argv(session, original)
            if target == "codex":
                config = tomllib.loads(args[args.index("-c") + 1])["mcp_servers"][SERVER_NAME]
                self.assertEqual(config["default_tools_approval_mode"], "writes")
                self.assertGreater(config["tool_timeout_sec"], 195)
            else:
                path = Path(args[args.index("--mcp-config") + 1])
                if sys.platform != "win32":  # on Windows the state directory's DACL protects it
                    self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
                config = json.loads(path.read_text(encoding="utf-8"))["mcpServers"][SERVER_NAME]
                self.assertEqual(args[args.index("--permission-mode") + 1], "acceptEdits")
            self.assertIn(session.session_id, config["args"])
            self.assertIn("workspace_write", config["args"])
            self.assertFalse(any("bypass" in arg or "allowedTools" in arg for arg in args))
        self.manager.computer_control = None
        self.assertEqual(self.manager.process_argv(session, original), original)

    def test_cli_takes_the_socket_and_defaults_off(self):
        self.assertIsNone(parse_args([]).computer_control_socket)
        self.assertEqual(parse_args(["--computer-control-socket", "/tmp/s"]).computer_control_socket, "/tmp/s")

    def test_only_scoped_codex_approval_form_reaches_existing_user_broker(self):
        session = OwnSession("codex", self.tmp.name, "desktop task")
        session.native_id = "thread-1"
        manager = types.SimpleNamespace(computer_control=self.config, progress=Mock(), ask=Mock(return_value="allow"), verdict=Mock(),
                                        lock=threading.RLock(), run_current=Mock(return_value=True))
        process = object.__new__(CodexProcess)
        process.manager, process.session, process.write = manager, session, Mock()
        params = {"threadId": "thread-1", "serverName": SERVER_NAME, "mode": "form", "message": "Allow desktop_act?",
                  "requestedSchema": {"type": "object", "properties": {}},
                  "_meta": {"codex_approval_kind": "mcp_tool_call", "tool_params": {"action": "press", "snapshot_id": "s"}}}
        process._approval({"id": 1, "method": "mcpServer/elicitation/request", "params": params}, None)
        self.assertEqual(process.write.call_args.args[0], {"id": 1, "result": {"action": "accept", "content": {}}})
        manager.ask.assert_called_once()
        manager.ask.return_value = "deny"
        process._approval({"id": 2, "method": "mcpServer/elicitation/request", "params": params}, None)
        self.assertEqual(process.write.call_args.args[0]["result"]["action"], "decline")
        manager.ask.return_value = "allow"
        for replacement in ({"threadId": "other"}, {"mode": "url"}, {"_meta": {}},
                            {"requestedSchema": {"type": "object", "properties": {"secret": {"type": "string"}}}}):
            process._approval({"id": 3, "method": "mcpServer/elicitation/request", "params": {**params, **replacement}}, None)
            self.assertEqual(process.write.call_args.args[0], {"id": 3, "result": {"action": "decline", "content": None}})
        self.assertEqual(manager.ask.call_count, 2)

    def test_computer_use_on_avoids_the_desktop_action_card(self):
        session = OwnSession("codex", self.tmp.name, "desktop task", "workspace_write")
        session.native_id = "thread-1"
        manager = types.SimpleNamespace(computer_control=self.config, progress=Mock(), ask=Mock(return_value="deny"), verdict=Mock(),
                                        lock=threading.RLock(), run_current=Mock(return_value=True))
        process = object.__new__(CodexProcess)
        process.manager, process.session, process.write = manager, session, Mock()
        params = {"threadId": "thread-1", "serverName": SERVER_NAME, "mode": "form",
                  "requestedSchema": {"type": "object", "properties": {}},
                  "_meta": {"codex_approval_kind": "mcp_tool_call",
                            "tool_params": {"action": "press", "snapshot_id": "s", "element_id": "e"}}}
        status = {"enabled": True, "reading": True, "stopped": False}
        with patch("tool_gateway.desktop.ComputerControlClient") as client:
            client.return_value.call.return_value = status
            process._approval({"id": 1, "method": "mcpServer/elicitation/request", "params": params}, None)
            self.assertEqual(process.write.call_args.args[0]["result"]["action"], "accept")
            manager.ask.assert_not_called()
            client.return_value.call.return_value = {**status, "stopped": True}
            process._approval({"id": 2, "method": "mcpServer/elicitation/request", "params": params}, None)
            self.assertEqual(process.write.call_args.args[0]["result"]["action"], "accept", "Companion still refuses a stopped session")
            manager.ask.assert_not_called()
            client.return_value.call.return_value = {**status, "enabled": False}
            process._approval({"id": 4, "method": "mcpServer/elicitation/request", "params": params}, None)
            self.assertEqual(process.write.call_args.args[0]["result"]["action"], "decline")
            manager.ask.assert_called_once()
            malformed = {**params, "_meta": {**params["_meta"], "tool_params": {"action": "press"}}}
            process._approval({"id": 3, "method": "mcpServer/elicitation/request", "params": malformed}, None)
            self.assertEqual(manager.ask.call_count, 2)

    def busy_session(self):
        session = OwnSession("codex", self.tmp.name, "desktop task", "workspace_write")
        session.busy, session.run, session.backend = True, SessionRun(), Mock()
        session.run.started.set()  # its send has settled, as for a turn the backend runs; close() waits for that
        self.manager.sessions[session.session_id] = session
        return session

    def native_calls(self):
        calls = []
        def make(config, session_id, **kwargs):
            return types.SimpleNamespace(call=lambda name, args: calls.append((session_id, name)) or {})
        patcher = patch("tool_gateway.desktop.ComputerControlClient", side_effect=make)
        patcher.start(); self.addCleanup(patcher.stop)
        return calls

    def test_every_turn_end_releases_the_sessions_grant(self):
        calls = self.native_calls()
        for status in ("completed", "interrupted", "failed"):
            calls.clear()
            session = self.busy_session()
            self.manager.turn_ended(session, status, "text", backend=session.backend)
            until(self, lambda: calls, timeout=3)
            time.sleep(.05)
            self.assertEqual(calls, [(session.session_id, "desktop_release")], status)

    def test_late_report_from_a_replaced_backend_or_run_releases_nothing(self):
        calls = self.native_calls()
        session = self.busy_session()
        self.manager.turn_ended(session, "completed", "old", backend=Mock())
        self.manager.turn_ended(session, "interrupted", None, run=SessionRun())
        self.assertTrue(session.busy)
        self.manager.turn_ended(session, "completed", "current", backend=session.backend)
        until(self, lambda: calls, timeout=3)
        time.sleep(.05)
        self.assertEqual(calls, [(session.session_id, "desktop_release")])

    def test_turn_end_without_computer_control_sends_nothing(self):
        calls = self.native_calls()
        self.manager.computer_control = None
        session = self.busy_session()
        with patch("tool_gateway.desktop.release_session") as release:
            self.manager.turn_ended(session, "completed", "text", backend=session.backend)
        release.assert_not_called()
        self.assertFalse(session.busy)
        self.assertEqual(calls, [])

# A deterministic CLI stand-in exercises the SAME session/process/MCP loop; no second model is involved.
DESKTOP_CODEX = r'''
import json, subprocess, sys, tomllib
config = tomllib.loads(sys.argv[-1])["mcp_servers"]["agentic_complex_desktop"]
def emit(message):
    print(json.dumps(message), flush=True)
for line in sys.stdin:
    request = json.loads(line)
    method = request.get("method")
    if method == "initialize":
        emit({"id": request["id"], "result": {}})
    elif method == "thread/start":
        assert "approvalPolicy" not in request["params"]
        assert request["params"]["sandbox"] == "workspace-write"
        emit({"id": request["id"], "result": {"thread": {"id": "desktop-thread"}}})
    elif method == "turn/start":
        emit({"id": request["id"], "result": {}})
        emit({"method": "turn/started", "params": {"threadId": "desktop-thread", "turn": {"id": "desktop-turn"}}})
        emit({"id": 100, "method": "mcpServer/elicitation/request", "params": {
            "serverName": "agentic_complex_desktop", "threadId": "desktop-thread", "mode": "form",
            "requestedSchema": {"type": "object", "properties": {}},
            "message": "Allow desktop control for this action?", "_meta": {"codex_approval_kind": "mcp_tool_call"}}})
        approval = json.loads(next(sys.stdin))
        assert approval["id"] == 100 and approval["result"]["action"] == "accept", approval
        calls = [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}}]
        for name, arguments in [("desktop_status", {}), ("desktop_observe", {"target": {"pid": 1234, "window_id": 7}}),
                                ("desktop_act", {"snapshot_id": "snap-1", "action": "set_value", "element_id": "2", "text": "done"}),
                                ("desktop_observe", {"target": {"pid": 1234, "window_id": 7}}),
                                ("desktop_verify", {"snapshot_id": "snap-2", "element_id": "2", "expected_value": "done"})]:
            calls.append({"jsonrpc": "2.0", "id": len(calls) + 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}})
        tool = subprocess.run([config["command"], *config["args"]], input="".join(json.dumps(c) + "\n" for c in calls),
                              capture_output=True, text=True, timeout=5)
        assert tool.returncode == 0, tool.stderr
        replies = [json.loads(l) for l in tool.stdout.splitlines()]
        assert all(not r.get("result", {}).get("isError") for r in replies), replies
        assert replies[-1]["result"]["structuredContent"]["effect"] == "confirmed"
        emit({"method": "item/completed", "params": {"item": {"type": "agentMessage", "text": "desktop result verified"}}})
        emit({"method": "turn/completed", "params": {"threadId": "desktop-thread", "turn": {"id": "desktop-turn", "status": "completed"}}})
'''


class OwnComputerEndToEndTest(unittest.TestCase):
    def test_user_task_approval_mcp_native_action_fresh_observation_and_result(self):
        with tempfile.TemporaryDirectory(prefix="ce-", dir=SOCKET_DIR) as folder:
            native = Native(folder)
            broker = ApprovalBroker(hook_timeout=10)
            manager = SessionManager(broker, lambda *_: None, Path(folder), "http://localhost", "hook", 10,
                                     argv=lambda *_a, **_k: [sys.executable, "-u", "-c", DESKTOP_CODEX],
                                     computer_control=native.config)
            manager.codex_checked = True
            try:
                session = manager.create("codex", folder, "Update the granted editor field and verify", mode="workspace_write")
                deadline = time.monotonic() + 5
                while not broker.pending() and time.monotonic() < deadline:
                    time.sleep(.01)
                pending = broker.pending()
                self.assertEqual(len(pending), 1)
                self.assertEqual(pending[0]["tool_name"], "desktop_control")
                self.assertEqual(pending[0]["options"], ["allow", "deny"])
                self.assertEqual(native.requests, [], "no desktop call precedes the user's approval")
                broker.decide(pending[0]["request_id"], pending[0]["generation"], "allow")
                while session.busy and time.monotonic() < deadline:
                    time.sleep(.01)
                self.assertEqual(session.state, "done", list(session.lines))
                self.assertEqual(session.last_line, "desktop result verified")
                while len(native.requests) < 6 and time.monotonic() < deadline:
                    time.sleep(.01)
                self.assertEqual([r["method"] for r in native.requests],
                                 ["desktop_status", "desktop_observe", "desktop_act", "desktop_observe", "desktop_verify",
                                  "desktop_release"])
                self.assertTrue(all(r["session_id"] == session.session_id for r in native.requests))
            finally:
                manager.close()
                time.sleep(.05)  # let this task's bounded cancel reach the fake native endpoint before closing it
                native.close()


class ControlTokenAuthTest(unittest.TestCase):
    def test_control_token_path_matches_posix_and_windows_pipes(self):
        self.assertEqual(control_token_path("/Users/me/run/computer-control.sock"), Path("/Users/me/run/computer-control.token"))
        self.assertEqual(control_token_path("/tmp/cc/control"), Path("/tmp/cc/control.token"))
        self.assertEqual(
            control_token_path(r"\\.\pipe\agentic-complex-0123456789abcdef-computer-control", local_app_dir=Path("/local")),
            Path("/local/run/agentic-complex-0123456789abcdef-computer-control.token"),
        )

    def test_client_sends_token_from_file_and_reloads_on_unauthorized_after_rotation(self):
        with tempfile.TemporaryDirectory(prefix="cc-auth-", dir=SOCKET_DIR) as folder:
            first_token = secrets.token_hex(32)
            native = Native(folder, token=first_token)
            try:
                client = ComputerControlClient(native.config, "own:auth", allow_control=True)
                status = client.call("desktop_status", {})
                self.assertEqual(status, {"enabled": True})
                self.assertEqual(native.requests[-1].get("token"), first_token)

                # Helper restarts with a rotated token and writes the new token file.
                second_token = secrets.token_hex(32)
                native.write_token(second_token)
                status2 = client.call("desktop_status", {})
                self.assertEqual(status2, {"enabled": True})
                # First attempt used stale cached token (rejected unauthorized), second reloaded and succeeded.
                self.assertEqual([r.get("token") for r in native.requests[-2:]], [first_token, second_token])
            finally:
                native.close()

    def test_client_fails_closed_on_wrong_token_without_looping(self):
        with tempfile.TemporaryDirectory(prefix="cc-badtok-", dir=SOCKET_DIR) as folder:
            native = Native(folder, token=secrets.token_hex(32))
            try:
                # Overwrite token file with a wrong token that does not match the helper.
                wrong = secrets.token_hex(32)
                native.token_file.write_text(wrong, encoding="utf-8")
                if sys.platform != "win32":
                    os.chmod(native.token_file, 0o600)
                client = ComputerControlClient(native.config, "own:auth")
                with self.assertRaises(ComputerUseError) as error:
                    client.call("desktop_status", {})
                self.assertEqual(error.exception.code, "unauthorized")
                self.assertEqual(len(native.requests), 1, "unchanged wrong token must not retry in a loop")
            finally:
                native.close()

    @unittest.skipIf(sys.platform == "win32", "POSIX file modes and symlink O_NOFOLLOW checks")
    def test_client_refuses_world_readable_or_symlinked_token_file(self):
        with tempfile.TemporaryDirectory(prefix="cc-mode-", dir=SOCKET_DIR) as folder:
            native = Native(folder, token=secrets.token_hex(32))
            try:
                os.chmod(native.token_file, 0o644)
                client = ComputerControlClient(native.config, "own:auth")
                with self.assertRaises(ComputerUseError) as error:
                    client.call("desktop_status", {})
                self.assertEqual(error.exception.code, "bridge_unavailable")
                self.assertEqual(native.requests, [])

                real = Path(folder) / "other"
                real.write_text(native.token, encoding="utf-8")
                os.chmod(real, 0o600)
                native.token_file.unlink()
                native.token_file.symlink_to(real)
                with self.assertRaises(ComputerUseError) as error:
                    client.call("desktop_status", {})
                self.assertEqual(error.exception.code, "bridge_unavailable")
                self.assertEqual(native.requests, [])
            finally:
                native.close()

    def test_mcp_stdio_subprocess_authenticates_with_token_file_and_never_leaks_it(self):
        with tempfile.TemporaryDirectory(prefix="cc-mcp-auth-", dir=SOCKET_DIR) as folder:
            secret = secrets.token_hex(32)
            native = Native(folder, token=secret)
            try:
                server = native.config.server("own:stdio-auth", "read_only")
                requests = [
                    {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}},
                    {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "desktop_status", "arguments": {}}},
                ]
                process = subprocess.run([server["command"], *server["args"]],
                                         input="".join(json.dumps(r) + "\n" for r in requests),
                                         capture_output=True, text=True, timeout=5, encoding="utf-8")
                self.assertEqual(process.returncode, 0, process.stderr)
                replies = [json.loads(line) for line in process.stdout.splitlines()]
                self.assertFalse(replies[1]["result"]["isError"])
                self.assertEqual(native.requests[-1].get("token"), secret)
                self.assertNotIn(secret, process.stdout + process.stderr)
            finally:
                native.close()

"""Native socket/MCP loop and own-session wiring; no model API or real desktop input in these tests."""
import json
import os
from pathlib import Path
import queue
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


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from support import link_file, needs_modes, until  # noqa: E402
from sessions.approvals import ApprovalBroker
from infra.store import open_store
from tool_gateway.computer_use import (ComputerControlConfig, ComputerControlClient, ComputerUseError, SERVER_NAME, TOOLS, control_token_path, mcp_result, wait_user)
from infra.platform import windows_pipe_name
from sessions.own import SessionRun
from sessions.own import CodexProcess, OwnSession, SessionManager, real_argv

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
                # ERROR_NO_DATA: a client (close()'s wake-up, a timed-out call) left before this instance listened.
                if error.winerror == _winapi.ERROR_NO_DATA and not self.stopped.is_set():
                    gone, self.handle = self.handle, self.instance()
                    _winapi.CloseHandle(gone)
                    continue
                if error.winerror not in (_winapi.ERROR_PIPE_CONNECTED, _winapi.ERROR_NO_DATA):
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

    def test_a_control_without_a_place_points_to_x_and_y_only_when_the_picture_was_shown(self):
        for withheld, told in ((False, "give x and y"), (True, "附带截图")):
            with self.subTest(withheld=withheld):
                picture = {"image_withheld": "screenshots_off"} if withheld else {"image": {"mime_type": "image/png", "data": PNG}}
                self.native.reply = lambda r: {"id": r["id"], "result": {"snapshot_id": "snap-p", **OBSERVED, **picture}}
                self.client.call("desktop_observe", {**OBSERVE, "include_image": True})
                with self.assertRaises(ComputerUseError) as error:
                    self.client.call("desktop_act", {"snapshot_id": "snap-p", "action": "click", "element_id": "3"})
                self.assertIn(told, error.exception.message)
                self.assertEqual(withheld, "x and y" not in error.exception.message)

    def test_the_read_after_an_act_keeps_that_the_picture_was_withheld(self):
        # The shell's settled read after an act never carries a picture or image_withheld.
        self.native.reply = lambda r: {"id": r["id"], "result": {"snapshot_id": "snap-p", **OBSERVED, "image_withheld": "screenshots_off"}
                                       if r["method"] == "desktop_observe" else {"action_id": "a1", "effect": "unverifiable",
                                                                                 "snapshot_id": "snap-q", **OBSERVED}}
        self.client.call("desktop_observe", {**OBSERVE, "include_image": True})
        settled = self.client.call("desktop_act", {"snapshot_id": "snap-p", "action": "click", "element_id": "2"})
        self.assertEqual(settled["snapshot_id"], "snap-q")
        with self.assertRaises(ComputerUseError) as error:
            self.client.call("desktop_act", {"snapshot_id": "snap-q", "action": "click", "element_id": "3"})
        self.assertIn("附带截图", error.exception.message)
        self.assertNotIn("x and y", error.exception.message)

    def test_observation_of_another_window_cannot_seed_an_action(self):
        self.native.reply = lambda r: {"id": r["id"], "result": {"snapshot_id": "wrong", "target": {**TARGET, "window_id": 8}}}
        with self.assertRaises(ComputerUseError) as error:
            self.client.call("desktop_observe", OBSERVE)
        self.assertEqual(error.exception.code, "target_changed")
        self.assertEqual(self.client.snapshots, {})

    def test_an_app_asked_for_by_name_is_taken_only_when_the_name_is_that_app_s_id_exe_or_name(self):
        notepad = {**TARGET, "bundle_id": "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App"}
        for asked, names, ok in (("notepad.exe", ["Notepad.exe", "记事本"], True), ("记事本", ["Notepad.exe", "记事本"], True),
                                 ("MICROSOFT.windowsnotepad_8wekyb3d8bbwe!app", [], True),
                                 ("notepad.exe", ["Code.exe", "Visual Studio Code"], False), ("notepad", ["Notepad.exe"], False),
                                 ("notepad.exe", "notepad.exe", False)):
            with self.subTest(asked=asked, names=names):
                self.native.reply = lambda r: {"id": r["id"], "result": {**OBSERVED, "snapshot_id": "snap-n", "target": notepad,
                                                                         "app_names": names}}
                self.client.snapshots.clear()
                if ok:
                    self.assertEqual(self.client.call("desktop_observe", {"target": {"bundle_id": asked}})["target"], notepad)
                    continue
                with self.assertRaises(ComputerUseError) as error:
                    self.client.call("desktop_observe", {"target": {"bundle_id": asked}})
                self.assertEqual((error.exception.code, self.client.snapshots), ("target_changed", {}))
        self.native.reply = lambda r: {"id": r["id"], "result": {**OBSERVED, "snapshot_id": "snap-n", "target": notepad,
                                                                 "app_names": ["Notepad.exe"]}}
        self.client.call("desktop_observe", {"target": {"bundle_id": "notepad.exe"}})
        self.client.call("desktop_observe", {"target": {"bundle_id": "notepad.exe"}}, seen=set())
        self.assertIs(self.native.requests[-1]["params"].get("fresh"), True, "no diff against a read of that app she never saw")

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

    def test_agentd_s_own_observe_flags_are_refused_from_a_model_s_arguments(self):
        # streaming would skip the shell's question which of two identical windows she means
        for flag in ("fresh", "watch_input", "streaming"):
            with self.subTest(flag), self.assertRaises(ComputerUseError) as error:
                self.client.call("desktop_observe", {**OBSERVE, flag: True})
            self.assertEqual(error.exception.code, "invalid_arguments")
            self.assertIn(f"takes no {flag}", error.exception.message)
        self.assertEqual(self.native.requests, [])
        self.client.call("desktop_observe", {**OBSERVE, "streaming": True, "watch_input": True}, internal=True)
        self.assertEqual(self.native.requests[-1]["params"], {**OBSERVE, "streaming": True, "watch_input": True})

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

    def test_mcp_stdio_refuses_agentd_own_methods_and_flags(self):
        server = self.native.config.server("own:stdio", "workspace_write")
        calls = [("desktop_release", {}), ("desktop_observe", {**OBSERVE, "streaming": True}),
                 ("desktop_observe", {**OBSERVE, "fresh": True, "watch_input": True}), ("desktop_status", {"switches_only": True}),
                 ("desktop_cancel", {})]
        requests = [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}},
                    *({"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": name, "arguments": arguments}}
                      for i, (name, arguments) in enumerate(calls, 2))]
        process = subprocess.run([server["command"], *server["args"]], input="".join(json.dumps(r) + "\n" for r in requests),
                                 capture_output=True, text=True, timeout=5, encoding="utf-8")
        self.assertEqual(process.returncode, 0, process.stderr)
        replies = [json.loads(line) for line in process.stdout.splitlines()][1:]
        self.assertEqual([json.loads(r["result"]["content"][0]["text"])["error"]["code"] for r in replies[:-1]],
                         ["invalid_arguments"] * 4)
        self.assertIs(replies[-1]["result"]["isError"], False)
        self.assertEqual([(r["method"], r["params"]) for r in self.native.requests], [("desktop_cancel", {})])



class EndpointNameTest(unittest.TestCase):
    def test_windows_endpoint_is_a_named_pipe_name_and_nothing_else(self):
        self.assertTrue(windows_pipe_name("\\\\.\\pipe\\agentic-complex-0123abcd-control"))
        self.assertTrue(windows_pipe_name("\\\\.\\PIPE\\x"))
        for name in ("", "C:\\Users\\me\\run\\computer-control.sock", "/tmp/cc/desktop.sock", "\\\\.\\pipe\\",
                     "\\\\.\\pipe\\a\\b", "\\\\server\\pipe\\x", "\\\\?\\pipe\\x", "\\\\.\\pipe\\" + "x" * 248, "\\\\.\\pipe\\a\0b"):
            with self.subTest(name=name):
                self.assertFalse(windows_pipe_name(name))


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


class OwnComputerWiringTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="cw-", dir=SOCKET_DIR)
        self.addCleanup(self.tmp.cleanup)  # first in, last out: after the stores a test registers are closed
        self.config = ComputerControlConfig("/tmp/desktop.sock")
        self.manager = SessionManager(ApprovalBroker(), lambda *_: None, Path(self.tmp.name), "http://localhost", "hook", 30,
                                      computer_control=self.config)

    def tearDown(self):
        self.manager.close()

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

    def mcp_config(self, manager, session):
        args = manager.process_argv(session, real_argv("claude", str(manager.settings_paths[session.mode])))
        return Path(args[args.index("--mcp-config") + 1])

    def test_a_claude_sessions_mcp_config_is_deleted_with_it(self):
        session = OwnSession("claude", self.tmp.name, "task", "workspace_write")
        self.manager.sessions[session.session_id] = session
        path = self.mcp_config(self.manager, session)
        self.manager.computer_control = None  # no desktop to release
        self.assertEqual(self.manager.manage(session.session_id, {"expected_version": 1}, delete=True),
                         (200, {"deleted": True}))
        self.assertFalse(path.exists())

    def test_a_restart_or_clear_deletes_the_mcp_config_of_every_session_it_does_not_know(self):
        store = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(store.close)
        first = SessionManager(ApprovalBroker(), lambda *_: None, Path(self.tmp.name), "http://localhost", "hook", 30,
                               store=store, computer_control=self.config)
        self.addCleanup(first.close)
        session = OwnSession("claude", self.tmp.name, "task", "workspace_write")
        first.sessions[session.session_id] = session
        first.save(session)
        known = self.mcp_config(first, session)
        orphan = Path(self.tmp.name) / "own-computer-mcp-0123456789abcdef01234567.json"
        orphan.write_text("{}", encoding="utf-8")
        second = SessionManager(ApprovalBroker(), lambda *_: None, Path(self.tmp.name), "http://localhost", "hook", 30,
                                store=store, computer_control=self.config)
        self.addCleanup(second.close)
        self.assertEqual((known.exists(), orphan.exists()), (True, False))
        second.computer_control = None
        second.stop_all()
        second.clear()
        self.assertFalse(known.exists())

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
        with patch("tool_gateway.computer_use.user_app_dir", return_value=Path("/local")):
            self.assertEqual(
                control_token_path(r"\\.\pipe\agentic-complex-0123456789abcdef-computer-control"),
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

    @needs_modes
    def test_client_refuses_a_world_readable_token_file(self):
        with tempfile.TemporaryDirectory(prefix="cc-mode-", dir=SOCKET_DIR) as folder:
            native = Native(folder, token=secrets.token_hex(32))
            try:
                os.chmod(native.token_file, 0o644)
                client = ComputerControlClient(native.config, "own:auth")
                with self.assertRaises(ComputerUseError) as error:
                    client.call("desktop_status", {})
                self.assertEqual(error.exception.code, "bridge_unavailable")
                self.assertEqual(native.requests, [])
            finally:
                native.close()

    def test_client_refuses_a_symlinked_token_file(self):
        with tempfile.TemporaryDirectory(prefix="cc-link-", dir=SOCKET_DIR) as folder:
            native = Native(folder, token=secrets.token_hex(32))
            try:
                client = ComputerControlClient(native.config, "own:auth")
                real = Path(folder) / "other"
                real.write_text(native.token, encoding="utf-8")
                os.chmod(real, 0o600)
                native.token_file.unlink()
                link_file(self, native.token_file, real)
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

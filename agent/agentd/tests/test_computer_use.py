"""Native socket/MCP loop and own-session wiring; no model API or real desktop input in these tests."""
import io
import json
import os
from pathlib import Path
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
from support import until  # noqa: E402
from test_tool_gateway_desktop import TREE, observed
from infra.store import open_store
from sessions.approvals import ApprovalBroker
from tools.computer_use_mcp import serve
from tool_gateway.computer_use import ComputerControlConfig, ComputerControlClient, ComputerUseError, MAX_TEXT, SERVER_NAME, wait_user
from sessions.own import OwnSession, SessionManager, SessionRun, real_argv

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

    def __init__(self, folder):
        self.requests, self.reply, self.observations = [], None, 0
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
        self.config = ComputerControlConfig(self.path)
        self.thread.start()

    def answer(self, request):
        self.requests.append(request)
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


class ObservationTest(unittest.TestCase):
    def setUp(self):
        self.client = ComputerControlClient(object(), 'test', allow_control=True)
        initial = observed('initial', TREE.replace('Name', 'Name = ann'))
        self.client._exchange = Mock(return_value=dict(initial, expires_in_s=60, focused='4', selected_text='ann', user_inputs=1))
        self.client.call('desktop_observe', {'target': {'pid': 7}})

    def wait(self, seconds, **changes):
        now = 0

        def idle(timeout):
            nonlocal now
            now += timeout
        self.client._exchange.side_effect = ({**observed(str(n), '', 'diff'), 'expires_in_s': 60, 'focused': '4',
                                              'selected_text': 'ann', 'user_inputs': 2, **changes} for n in range(4))
        return wait_user(self.client, {'snapshot_id': 'initial', 'element_id': '4', 'timeout_s': seconds},
                         types.SimpleNamespace(get=idle), is_current=lambda: True, clock=lambda: now)

    def test_selecting_text_in_the_focused_field_counts_without_a_tree_change(self):
        result = self.wait(2, selected_text='an')
        self.assertEqual((result['outcome'], result['selected_text']), ('target', 'an'))

    def test_a_change_seen_before_the_deadline_counts_while_the_window_settles(self):
        result = self.wait(1, tree='~\t4 text field Name = lee')
        self.assertEqual((result['outcome'], result['tree']), ('target', '~\t4 text field Name = lee'))

    def test_a_window_closing_after_user_input_preserves_the_action_receipt(self):
        receipt = dict(action_id='send', effect='confirmed', verified=True, dispatched=True, user_acted=True)
        self.client._exchange.side_effect = [receipt, ComputerUseError('target_ambiguous', 'window closed')]
        result = self.client.call('desktop_act', dict(snapshot_id='initial', element_id='3', action='press', consequence='send'))
        self.assertEqual(result, {**receipt, 'readback_error': 'target_ambiguous'})


class ComputerUseTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="cc-", dir=SOCKET_DIR)
        self.native = Native(self.tmp.name)
        self.client = ComputerControlClient(self.native.config, "own:test", allow_control=True)

    def tearDown(self):
        self.native.close()
        self.tmp.cleanup()

    def test_observation_of_another_window_cannot_seed_an_action(self):
        self.native.reply = lambda r: {"id": r["id"], "result": {"snapshot_id": "wrong", "target": {**TARGET, "window_id": 8}}}
        with self.assertRaises(ComputerUseError) as error:
            self.client.call("desktop_observe", OBSERVE)
        self.assertEqual(error.exception.code, "target_changed")
        self.assertEqual(self.client.snapshots, {})

    def test_only_a_read_of_the_window_whose_last_read_the_caller_never_saw_gives_the_whole_tree(self):
        def reply(request):
            window = request["params"]["target"].get("window_id", 8)
            earlier = not request["params"].get("fresh") and any(r["params"]["target"].get("window_id", 8) == window
                                                                  for r in self.native.requests[:-1])
            return {"id": request["id"], "result": {**OBSERVED, "snapshot_id": f"snap-{len(self.native.requests)}",
                                                    "target": {**TARGET, "window_id": window}, "tree": TREE,
                                                    **({"mode": "diff", "tree": "~\t5 button Saved"} if earlier else {})}}
        self.native.reply = reply
        seen = set()

        def read(target, shown=True):
            result = self.client.call("desktop_observe", {"target": {"pid": TARGET["pid"], **target}}, seen=seen)
            if shown:
                seen.add(result["snapshot_id"])
            return result["mode"], result["tree"]
        whole, diff = ("full", TREE), ("diff", "~\t5 button Saved")
        self.assertEqual([read({"window_id": 7}), read({"window_id": 7}, shown=False), read({}), read({}), read({})],
                         [whole, diff, whole, diff, diff])
        self.assertEqual([read({"window_id": 7}), read({"window_id": 7})], [("full", TREE.replace("Save", "Saved")), diff])

    def test_after_a_read_that_did_not_arrive_the_next_one_is_whole(self):
        shown, sent = [TREE], []  # what the shell read last, which the next difference starts from

        def reply(request):
            params = request["params"]
            sent.append(params.get("fresh", False))
            if fails.pop("now", None):
                shown[0] = TREE.replace("Save", "Pay")
                return {"id": request["id"], "error": {"code": "secure_input", "message": ""}}
            mode, tree = ("diff", "") if len(sent) > 1 and not params.get("fresh") else ("full", shown[0])
            return {"id": request["id"], "result": {**OBSERVED, "snapshot_id": f"snap-{len(sent)}", "mode": mode, "tree": tree}}
        self.native.reply, fails = reply, {}
        act = {"action": "press", "consequence": "none", "element_id": "2"}
        for method in ("desktop_act", "desktop_observe"):
            with self.subTest(method=method):
                shown[0] = TREE
                sent.clear()
                seen = self.client.call("desktop_observe", OBSERVE)["snapshot_id"]
                fails["now"] = True
                with self.assertRaises(ComputerUseError):
                    self.client.call(method, {"snapshot_id": seen, **act} if method == "desktop_act" else OBSERVE)
                with self.assertRaises(ComputerUseError) as error:
                    self.client.call("desktop_act", {"snapshot_id": seen, **act})
                self.assertEqual(error.exception.code, "unknown_snapshot")
                now = self.client.call("desktop_observe", OBSERVE, seen={seen})
                self.assertEqual((now["mode"], now["tree"], sent[-1]), ("full", shown[0], True))

    def test_the_user_working_on_does_not_take_back_what_an_act_came_to(self):
        for answer, facts in (({"result": {"action_id": "a", "effect": "confirmed", "verified": True, "user_acted": True}},
                               {"action_id": "a", "effect": "confirmed", "verified": True}),
                              ({"error": {"code": "user_paused", "message": "", "dispatched": False}}, {"dispatched": False})):
            self.native.reply = lambda r: {"id": r["id"], "result": {**OBSERVED, "snapshot_id": "snap"}}
            seen = self.client.call("desktop_observe", OBSERVE)["snapshot_id"]
            self.native.reply = lambda r, answer=answer: {"id": r["id"], **(answer if r["method"] == "desktop_act" else
                                                                            {"error": {"code": "user_paused", "message": ""}})}
            self.assertEqual(self.client.call("desktop_act", {"snapshot_id": seen, "action": "press", "consequence": "none", "element_id": "2"}),
                             {**facts, "user_acted": True})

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

    def test_read_only_or_unobserved_actions_never_reach_native(self):
        readonly = ComputerControlClient(self.native.config, "own:read")
        for client, code in ((readonly, "task_read_only"), (self.client, "unknown_snapshot")):
            with self.assertRaises(ComputerUseError) as error:
                client.call("desktop_act", {"snapshot_id": "guessed", "action": "press", "consequence": "none", "element_id": "2"})
            self.assertEqual(error.exception.code, code)
        self.assertEqual(self.native.requests, [])

    def test_a_text_of_the_length_the_tool_states_reaches_native_in_any_script(self):
        for text in ("a" * MAX_TEXT, "中" * MAX_TEXT, "😀" * MAX_TEXT):
            seen = self.client.call("desktop_observe", OBSERVE)["snapshot_id"]
            self.client.call("desktop_act", {"snapshot_id": seen, "action": "insert_text", "text": text, "consequence": "none"})
            self.assertEqual(self.native.requests[-1]["params"]["text"], text)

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

    def test_mcp_stdio_refuses_agentd_own_methods_and_flags(self):
        server = self.native.config.server("own:stdio", "workspace_write")
        calls = [("desktop_release", {}),
                 ("desktop_observe", {**OBSERVE, "fresh": True, "watch_input": True}),
                 ("desktop_cancel", {}), ("desktop_status", {})]
        requests = [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}},
                    *({"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": name, "arguments": arguments}}
                      for i, (name, arguments) in enumerate(calls, 2))]
        process = subprocess.run([server["command"], *server["args"]], input="".join(json.dumps(r) + "\n" for r in requests),
                                 capture_output=True, text=True, timeout=5, encoding="utf-8")
        self.assertEqual(process.returncode, 0, process.stderr)
        replies = [json.loads(line) for line in process.stdout.splitlines()][1:]
        self.assertEqual([json.loads(r["result"]["content"][0]["text"])["error"]["code"] for r in replies[:-1]],
                         ["invalid_arguments"] * 3)
        self.assertIs(replies[-1]["result"]["isError"], False)
        self.assertEqual([(r["method"], r["params"]) for r in self.native.requests], [("desktop_status", {})])


class OwnComputerWiringTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="cw-", dir=SOCKET_DIR)
        self.addCleanup(self.tmp.cleanup)  # first in, last out: after the stores a test registers are closed
        self.config = ComputerControlConfig("/tmp/desktop.sock")
        self.manager = SessionManager(ApprovalBroker(), lambda *_: None, Path(self.tmp.name), "http://localhost", "hook",
                                      store=open_store(Path(self.tmp.name) / "own.sqlite"),
                                      computer_control=self.config)
        self.addCleanup(self.manager.store.close)

    def tearDown(self):
        self.manager.close()

    def test_optional_scoped_mcp_config_preserves_modes_and_contains_no_approval_bypass(self):
        for target in ("codex", "claude"):
            session = OwnSession(target, self.tmp.name, "task", "workspace_write")
            original = real_argv(target, str(self.manager.settings_path), approval=self.manager.approval(session))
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
                self.assertEqual(args[args.index("--permission-mode") + 1], "auto")
            self.assertIn(session.session_id, config["args"])
            self.assertIn("workspace_write", config["args"])
            self.assertFalse(any("bypass" in arg or "--allowed" in arg for arg in args))
        self.manager.computer_control = None
        self.assertEqual(self.manager.process_argv(session, original), original)

    def test_a_dispatched_agent_is_told_to_judge_an_act_itself_and_states_no_consequence(self):
        output = io.StringIO()
        serve(None, io.BytesIO(b'{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}\n'), output)
        [act] = [tool for tool in json.loads(output.getvalue())["result"]["tools"] if tool["name"] == "desktop_act"]
        self.assertNotIn("consequence", json.dumps(act))
        self.assertIn("stop before it", act["description"])

    def test_every_turn_end_releases_the_sessions_grant(self):
        calls = []
        def make(config, session_id, **kwargs):
            return types.SimpleNamespace(call=lambda name, args: calls.append((session_id, name)) or {})
        patcher = patch("tool_gateway.desktop.ComputerControlClient", side_effect=make)
        patcher.start(); self.addCleanup(patcher.stop)
        for status in ("completed", "interrupted", "failed"):
            calls.clear()
            session = OwnSession("codex", self.tmp.name, "desktop task", "workspace_write")
            session.busy, session.run, session.backend = True, SessionRun(), Mock()
            session.run.started.set()  # its send has settled, as for a turn the backend runs; close() waits for that
            self.manager.sessions[session.session_id] = session
            self.manager.turn_ended(session, status, "text", backend=session.backend)
            until(self, lambda: calls, timeout=3)
            time.sleep(.05)
            self.assertEqual(calls, [(session.session_id, "desktop_release")], status)
        calls.clear()
        self.manager.use_desktop(None)  # computer_use switched off
        until(self, lambda: len(calls) == 3, timeout=3)
        self.assertEqual({name for _, name in calls}, {"desktop_cancel"})
        self.assertEqual(self.manager.process_argv(session, ["codex"]), ["codex"])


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
        assert request["params"]["approvalsReviewer"] == "auto_review"
        assert request["params"]["sandbox"] == "workspace-write"
        emit({"id": request["id"], "result": {"thread": {"id": "desktop-thread"}}})
    elif method == "turn/start":
        emit({"id": request["id"], "result": {"turn": {"id": "desktop-turn"}}})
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
                                ("desktop_observe", {"target": {"pid": 1234, "window_id": 7}})]:
            calls.append({"jsonrpc": "2.0", "id": len(calls) + 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}})
        tool = subprocess.run([config["command"], *config["args"]], input="".join(json.dumps(c) + "\n" for c in calls),
                              capture_output=True, text=True, timeout=5)
        assert tool.returncode == 0, tool.stderr
        replies = [json.loads(l) for l in tool.stdout.splitlines()]
        assert all(not r.get("result", {}).get("isError") for r in replies), replies
        emit({"method": "item/completed", "params": {"threadId": "desktop-thread", "item": {"type": "agentMessage", "text": "desktop result verified"}}})
        emit({"method": "turn/completed", "params": {"threadId": "desktop-thread", "turn": {"id": "desktop-turn", "status": "completed"}}})
'''


class OwnComputerEndToEndTest(unittest.TestCase):
    def test_user_task_approval_mcp_native_action_fresh_observation_and_result(self):
        with tempfile.TemporaryDirectory(prefix="ce-", dir=SOCKET_DIR) as folder:
            native, store = Native(folder), open_store(Path(folder) / "own.sqlite")
            broker = ApprovalBroker(hook_timeout=10)
            manager = SessionManager(broker, lambda *_: None, Path(folder), "http://localhost", "hook",
                                     argv=lambda *_a, **_k: [sys.executable, "-u", "-c", DESKTOP_CODEX],
                                     store=store,
                                     computer_control=native.config)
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
                self.assertEqual(session.state, "done", manager.lines(session.session_id, 0))
                self.assertEqual(session.last_line, "desktop result verified")
                while len(native.requests) < 5 and time.monotonic() < deadline:
                    time.sleep(.01)
                self.assertEqual([r["method"] for r in native.requests],
                                 ["desktop_status", "desktop_observe", "desktop_act", "desktop_observe", "desktop_release"])
                self.assertTrue(all(r["session_id"] == session.session_id for r in native.requests))
            finally:
                manager.close()
                time.sleep(.05)  # let this task's bounded cancel reach the fake native endpoint before closing it
                native.close()
                store.close()

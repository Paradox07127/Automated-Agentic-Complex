"""Real Codex CLI against synthetic local Responses; no account/model charges."""
import asyncio
from contextlib import closing
import importlib.util
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness import codex_runner
from character_agent.harness.codex_runner import (RunnerFailure, policy_settings,
    toml_value)
from character_agent.harness.cli_transports import CodexConfig, ManagedCodexSession
from character_agent.harness.discovery import runtime_version
from support import HANG, program, serve_in_thread

# Every bridged harness config names the directory its own tools work in.
WORK = {"workspace_dir": tempfile.gettempdir(), "native_tools": False}
_spec = importlib.util.spec_from_file_location(
    "c8_validate", Path(__file__).resolve().parents[3] / "protocol/C8-harness-runner/validate.py")
c8 = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(c8)


class _Recorded:
    """Runner process whose stdout lines are also kept for the C8 validator."""
    def __init__(self, proc, frames):
        self._proc, self._frames, self.stdout = proc, frames, self

    def readline(self, limit):
        raw = self._proc.stdout.readline(limit)
        if raw:
            self._frames.append(raw.decode())
        return raw

    def __getattr__(self, name):
        return getattr(self._proc, name)


def capture_frames(session):
    frames, read = [], session._read
    session._read = lambda proc, generation, events: read(_Recorded(proc, frames), generation, events)
    return frames


def binaries(verified=True):
    result = []
    local = os.environ.get("AAC_TEST_CODEX_BIN") or shutil.which("codex")
    if local:
        result.append(local)
    app = Path('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex')
    if app.is_file():
        result.append(str(app))
    return [p for p in result if runtime_version(p,'codex') is not None]


def tool_names(payload):
    names = []
    def read(tools):
        for tool in tools:
            if tool.get("type") == "namespace":
                read(tool.get("tools", []))
            else:
                names.append(tool.get("name", tool.get("type")))
    read(payload.get("tools", []))
    for item in payload.get("input", []):
        read(item.get("tools", []))
    return names


class ResponsesFixture:
    def __init__(self, action=None):
        self.requests = []
        self.action = action
        fixture = self
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fixture.requests.append(payload)
                first = len(fixture.requests) == 1 and fixture.action is not None
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                if first:
                    item = dict(fixture.action, id="item_fixture", call_id="call_fixture")
                    events = [{"type": "response.output_item.added", "output_index": 0, "item": item},
                              {"type": "response.output_item.done", "output_index": 0, "item": item}]
                else:
                    item = {"id": "msg_fixture", "type": "message", "role": "assistant", "phase": "final_answer",
                            "status": "completed", "content": [{"type": "output_text", "text": "Synthetic result verified.", "annotations": []}]}
                    events = [{"type": "response.output_item.added", "output_index": 0,
                               "item": {**item, "status": "in_progress", "content": []}},
                              {"type": "response.content_part.added", "item_id": "msg_fixture", "output_index": 0,
                               "content_index": 0, "part": {"type": "output_text", "text": "", "annotations": []}},
                              {"type": "response.output_text.delta", "item_id": "msg_fixture", "output_index": 0,
                               "content_index": 0, "delta": "Synthetic result verified."},
                              {"type": "response.output_item.done", "output_index": 0, "item": item}]
                events.insert(0, {"type": "response.created", "response": {"id": "resp_fixture", "object": "response", "status": "in_progress", "output": []}})
                events.append({"type": "response.completed", "response": {"id": "resp_fixture", "object": "response",
                    "status": "completed", "output": [item], "usage": {"input_tokens": 2, "output_tokens": 3, "total_tokens": 5}}})
                for event in events:
                    self.wfile.write(("event: " + event["type"] + "\ndata: " + json.dumps(event) + "\n\n").encode())
                self.wfile.flush()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)

    def __enter__(self):
        self.thread = serve_in_thread(self.server)
        return self

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server.server_port}/v1"

    def __exit__(self, *_):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)


class CodexPolicyTests(unittest.TestCase):
    def test_native_login_does_not_require_or_copy_an_api_key(self):
        config = CodexConfig("/tmp/test-state", "gpt-6.1-sol", cli_path=str(Path("/fixture/codex").absolute()), auth_mode="existing_login", **WORK)
        config.validate()
        policy = policy_settings(Path("/tmp/test-state"), Path("/tmp/catalog"), config.wire())
        self.assertNotIn("model_provider", policy)
        self.assertNotIn("model_providers.agentic_complex_api", policy)
        self.assertFalse(policy["features"]["hooks"])

    def test_restricted_sessions_turn_off_each_user_mcp_server(self):
        config = {"model": "m", "native_tools": False, "auth_mode": "existing_login", "web_access": "off"}
        self.assertEqual(policy_settings(Path("/tmp/s"), Path("/tmp/c"), config)["mcp_servers"], {})
        self.assertEqual(policy_settings(Path("/tmp/s"), Path("/tmp/c"), config, ["user.tools"])["mcp_servers"],
                         {"user.tools": {"enabled": False}})
        self.assertNotIn("mcp_servers", policy_settings(Path("/tmp/s"), None, {**config, "native_tools": True}, ["x"]))

    def test_product_login_unknown_runtime_and_nonprivate_urls_fail_before_execution(self):
        cli = str(Path(tempfile.gettempdir(), "fixture", "codex"))  # absolute on this platform
        CodexConfig("/tmp/a", "m", cli_path=cli, auth_mode="product_login", native_home="/tmp/home", **WORK).validate()
        for config, code in ((CodexConfig("/tmp/a", "m", cli_path=cli, auth_mode="product_login", native_home="/tmp/home",
                                          base_url="https://proxy.example/v1", **WORK), "native_login_requires_native_provider"),
                             (CodexConfig("/tmp/a", "m", "key", **WORK), "local_cli_path_required"),
                             (CodexConfig("/tmp/a", "m", "key", cli_path=cli, base_url="http://remote.example", **WORK), "invalid_api_url")):
            with self.subTest(code=code), self.assertRaisesRegex(ValueError, code):
                config.validate()
        self.assertEqual(toml_value({"name.with.dot": False}), '{"name.with.dot"=false}')

    def test_a_saved_key_never_reaches_a_host_saved_after_it(self):
        from character_agent.harness.registry import _codex_session
        # The key was read before the user saved another host, which cleared it.
        saved = {'backends': {'openai': {'base_url': 'https://new.example/v1/'}}}
        integration = SimpleNamespace(_selected_runtime=lambda config: {'entry_supported': True, 'path': '/fixture/codex'},
                                      python='/fixture/python', server=SimpleNamespace(models=SimpleNamespace(
                                          snapshot=lambda: saved)))
        common = dict(state_dir='/tmp/codex', api_key='old-key', model='m', runtime_source='local', **WORK)
        with self.assertRaisesRegex(ValueError, 'missing_provider_api_key'):
            _codex_session(integration, {'backend': 'codex', 'auth_source': 'api_key'}, common, [])
        saved['backends']['openai']['api_key'] = 'new-key'
        session = _codex_session(integration, {'backend': 'codex', 'auth_source': 'api_key'}, dict(common), [])
        self.assertEqual((session.config.api_key, session.config.base_url), ('new-key', 'https://new.example/v1'))


class CodexNativeConfigTests(unittest.IsolatedAsyncioTestCase):
    async def start(self, directory, native_tools, workspace, mcp_list="[]", effective=None):
        requests, ready = [], []
        async def request(method, params, timeout=15):
            requests.append((method, params))
            return {"initialize": {}, "config/read": {"config": effective or {}},
                    "thread/start": {"thread": {"id": "thread-1"}}}[method]
        client = SimpleNamespace(start=AsyncMock(), write=AsyncMock(), disconnect=AsyncMock(),
                                 proc=SimpleNamespace(pid=4343), request=AsyncMock(side_effect=request))
        subject = codex_runner.CodexRunner()
        subject.emit = ready.append
        command = AsyncMock(side_effect=["codex-cli 0.171.0", json.dumps({"models": [{"slug": "gpt-6.1-sol"}]}), mcp_list])
        self.command = command
        backfilled(directory)
        with patch.object(codex_runner, "AppServer", return_value=client) as server, \
                patch.object(subject, "_command", command):
            await subject.initialize({"tools": [], "system_prompt": "Persona fixture.", "config": {
                "state_dir": directory, "model": "gpt-6.1-sol", "cli_path": sys.executable,
                "auth_mode": "existing_login", "workspace_dir": workspace, "native_tools": native_tools,
                "web_access": "off"}})
        argv = server.call_args.args[0]
        keys = [argv[i + 1].split("=", 1)[0] for i, value in enumerate(argv) if value == "-c"]
        return keys, dict(requests)["thread/start"], ready[0], command.call_count

    async def test_native_tools_load_user_config_and_work_in_workspace(self):
        with tempfile.TemporaryDirectory() as directory, tempfile.TemporaryDirectory() as workspace:
            keys, thread, ready, commands = await self.start(directory, True, workspace)
        self.assertFalse({"approval_policy", "sandbox_mode", "features", "mcp_servers", "developer_instructions",
                          "model_catalog_json"}.intersection(keys))
        self.assertEqual((thread["cwd"], thread["runtimeWorkspaceRoots"]), (workspace, [workspace]))
        for key in ("sandbox", "approvalPolicy", "approvalsReviewer", "environments", "baseInstructions"):
            self.assertNotIn(key, thread)
        self.assertEqual((thread["developerInstructions"], thread["ephemeral"]), ("Persona fixture.", True))
        self.assertFalse(ready["tool_inventory_verified"])
        self.assertEqual(ready["capabilities"]["builtin_tools"], "unverified")

    async def test_semantic_tasks_turn_off_the_users_mcp_servers_or_do_not_start(self):
        listed = json.dumps([{"name": "user.tools", "enabled": True}])
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(RunnerFailure, "codex_mcp_servers_not_disabled"):
                await self.start(directory, False, directory, listed,
                                 {"mcp_servers": {"user.tools": {"command": "/fixture/mcp", "enabled": True}}})
        with tempfile.TemporaryDirectory() as directory:
            keys, _, ready, _ = await self.start(directory, False, directory, listed,
                                                 {"mcp_servers": {"user.tools": {"command": "/fixture/mcp", "enabled": False}}})
        self.assertIn("mcp_servers", keys)
        self.assertTrue(ready["tool_inventory_verified"])
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(RunnerFailure, "codex_mcp_list_unavailable"):
                await self.start(directory, False, directory, json.dumps({"user.tools": {}}))


def backfilled(state_dir, status="complete"):
    """The runner's Codex state database as app-server leaves it once its startup scan of CODEX_HOME has `status`."""
    sqlite_home = Path(state_dir) / "isolated-state-v1" / "sqlite"
    sqlite_home.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(sqlite_home / "state_5.sqlite")
    with db:
        db.execute("CREATE TABLE IF NOT EXISTS backfill_state (id INTEGER PRIMARY KEY CHECK (id = 1), status TEXT NOT NULL,"
                   " last_watermark TEXT, last_success_at INTEGER, updated_at INTEGER NOT NULL)")
        db.execute("INSERT OR REPLACE INTO backfill_state VALUES (1, ?, NULL, 0, 0)", (status,))
    db.close()


# A codex CLI: `--version`, and an app-server that, like Codex's, marks its sqlite_home's state database backfilled before
# it answers initialize. FAKE_CODEX_RECORD gets each run's argv and CODEX_HOME. An app-server whose CODEX_HOME is not
# FAKE_CODEX_USER_HOME exits at once when FAKE_CODEX_PRESEED is "exit".
FAKE_CODEX = r'''
import json, os, sqlite3, sys
from pathlib import Path
args = sys.argv[1:]
with open(os.environ["FAKE_CODEX_RECORD"], "a") as record:
    record.write(json.dumps({"argv": args, "home": os.environ.get("CODEX_HOME")}) + "\n")
if args == ["--version"]:
    print("codex-cli 0.172.0"); sys.exit()
if os.environ.get("CODEX_HOME") != os.environ["FAKE_CODEX_USER_HOME"] and os.environ.get("FAKE_CODEX_PRESEED") == "exit":
    sys.exit(1)
sqlite_home = Path(json.loads(next(a for a in args if a.startswith("sqlite_home=")).split("=", 1)[1]))
sqlite_home.mkdir(parents=True, exist_ok=True)
db = sqlite3.connect(sqlite_home / "state_5.sqlite")
with db:
    db.execute("CREATE TABLE IF NOT EXISTS backfill_state (id INTEGER PRIMARY KEY CHECK (id = 1), status TEXT NOT NULL,"
               " last_watermark TEXT, last_success_at INTEGER, updated_at INTEGER NOT NULL)")
    db.execute("INSERT OR REPLACE INTO backfill_state VALUES (1, 'complete', NULL, 0, 0)")
db.close()
replies = {"initialize": {}, "config/read": {"config": {}}, "thread/start": {"thread": {"id": "thread-1"}}}
for raw in sys.stdin:
    m = json.loads(raw)
    if "id" in m:
        sys.stdout.write(json.dumps({"id": m["id"], "result": replies[m["method"]]}) + "\n"); sys.stdout.flush()
'''


class CodexPrewarmTests(unittest.TestCase):
    def test_a_prewarmed_runner_no_query_reaches_retires_after_the_idle_wait(self):
        directory = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, directory, True)
        source = directory / "fake_codex.py"
        source.write_text(FAKE_CODEX, encoding="utf-8")
        cli = program(directory, "codex", source)
        session = ManagedCodexSession(CodexConfig(directory / "state", "gpt-6.1-sol", "synthetic-key", cli_path=cli,
                                                  workspace_dir=str(directory), native_tools=True), [])
        self.addCleanup(session.close)
        session.IDLE_SECONDS = .2
        with patch.dict(os.environ, {"FAKE_CODEX_USER_HOME": str(directory / "user-codex-home")}):
            session.prewarm()
            child = session._proc
            self.assertIsNotNone(child)
            deadline = time.monotonic() + 5
            while session._proc is not None and time.monotonic() < deadline:
                time.sleep(.02)
        self.assertIsNone(session._proc)
        child.wait(timeout=5)


class CodexRunnerExitTests(unittest.TestCase):
    def test_a_runner_whose_init_fails_exits_cleanly_while_its_stdin_is_open(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = subprocess.Popen([sys.executable, "-I", "-B", codex_runner.__file__], stdin=subprocess.PIPE,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
            try:
                proc.stdin.write((json.dumps({"v": 1, "type": "init", "system_prompt": "Fixture", "tools": [],
                                              "config": {"state_dir": tmp, "model": "fixture",
                                                         "auth_mode": "existing_login"}}) + "\n").encode())
                proc.stdin.flush()
                frame = json.loads(proc.stdout.readline())
                code = proc.wait(10)
                stderr = proc.stderr.read().decode()
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
                for stream in (proc.stdin, proc.stdout, proc.stderr):
                    stream.close()
        self.assertEqual((frame["type"], frame["code"]), ("error", "local_cli_path_required"))
        self.assertEqual(code, 0, stderr)
        self.assertNotIn("Fatal Python error", stderr)


# An app server that answers turn/start late ("slow-start"), with 600 notifications behind it ("flood"), with the
# turn's end ("complete") or its failure on a lost response stream ("stream-lost"), or exits with code 3 right after
# ("exit"), and ends the turn once turn/interrupt names it. turn/steer is taken, or refused as a review turn's
# ("not-steerable"). argv[2], if given, records each request.
FAKE_APP_SERVER = r'''
import json, sys, time
def line(message): return json.dumps(message, separators=(",", ":")) + "\n"
for raw in sys.stdin:
    m = json.loads(raw)
    if len(sys.argv) > 2:
        with open(sys.argv[2], "a") as record: record.write(raw)
    if m.get("method") == "thread/inject_items":
        sys.stdout.write(line({"id": m["id"], "result": {}})); sys.stdout.flush()
    elif m.get("method") == "turn/start":
        if sys.argv[1] == "slow-start": time.sleep(.3)
        # Short notifications: the answer and all of them reach the runner in one pipe read.
        flood = line({"method": "n"}) * 600 if sys.argv[1] == "flood" else ""
        if sys.argv[1] == "complete":
            flood = line({"method": "turn/completed", "params": {"threadId": "thread-1",
                                                                 "turn": {"id": "turn-1", "status": "completed"}}})
        if sys.argv[1] == "stream-lost":
            flood = line({"method": "turn/completed", "params": {"threadId": "thread-1", "turn": {
                "id": "turn-1", "status": "failed", "error": {"message": "stream disconnected before completion",
                "codexErrorInfo": {"responseStreamDisconnected": {"httpStatusCode": None}}}}}})
        sys.stdout.write(line({"id": m["id"], "result": {"turn": {"id": "turn-1"}}}) + flood); sys.stdout.flush()
        if sys.argv[1] == "exit": sys.exit(3)
    elif m.get("method") == "turn/steer":
        reply = {"error": {"code": -32600, "message": "cannot steer a review turn", "data": {"codexErrorInfo": {
            "activeTurnNotSteerable": {"turnKind": "review"}}}}} if sys.argv[1] == "not-steerable" else {"result": {"turnId": "turn-1"}}
        sys.stdout.write(line({"id": m["id"], **reply})); sys.stdout.flush()
    elif m.get("method") == "turn/interrupt" and m["params"]["turnId"] == "turn-1":
        sys.stdout.write(line({"id": m["id"], "result": {}}) + line({"method": "turn/completed", "params": {
            "threadId": "thread-1", "turn": {"id": "turn-1", "status": "interrupted"}}})); sys.stdout.flush()
'''


class CodexTurnTests(unittest.IsolatedAsyncioTestCase):
    async def start(self, mode, message=None):
        subject = codex_runner.CodexRunner()
        frames = []
        subject.emit = frames.append
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        subject.record = Path(directory.name) / "requests.jsonl"
        subject.client = codex_runner.AppServer([sys.executable, "-I", "-c", FAKE_APP_SERVER, mode, str(subject.record)],
                                                dict(os.environ), directory.name, subject.server_request)
        await subject.client.start()
        self.addAsyncCleanup(subject.client.disconnect)
        subject.thread_id, subject.model, subject.config = "thread-1", "model", {"auth_mode": "existing_login"}
        subject.active = {"id": "run-1", "cancelled": False}
        subject.run_task = asyncio.create_task(subject.run(message or {"prompt": "Synthetic", "history": None}))
        return subject, frames

    async def test_a_cancel_while_the_turn_starts_interrupts_the_new_turn(self):
        subject, frames = await self.start("slow-start")
        await asyncio.sleep(.1)
        await subject.interrupt("run-1")
        # wait_for would cancel the run, which then ends as cancelled anyway.
        self.assertTrue((await asyncio.wait({subject.run_task}, timeout=30))[0])
        self.assertEqual((frames[-1]["type"], frames[-1]["subtype"]), ("result", "cancelled"))

    async def steered(self, mode):
        subject, frames = await self.start(mode)
        for _ in range(100):
            if subject.turn_id:
                break
            await asyncio.sleep(.02)
        await subject.steer({"run_id": "run-1", "steer_id": "steer-1", "text": "change of plan"})
        await subject.interrupt("run-1")
        self.assertTrue((await asyncio.wait({subject.run_task}, timeout=30))[0])
        requests = [(m["method"], m["params"]) for m in map(json.loads, subject.record.read_text(encoding="utf-8").splitlines())]
        return [f for f in frames if f["type"] == "steer_result"], [r for r in requests if r[0] == "turn/steer"]

    async def test_a_steer_reaches_the_running_turn(self):
        results, requests = await self.steered("steer")
        self.assertEqual(results, [{"type": "steer_result", "run_id": "run-1", "steer_id": "steer-1", "accepted": True,
                                    "code": None}])
        self.assertEqual(requests, [("turn/steer", {"threadId": "thread-1", "input": [{"type": "text", "text": "change of plan"}],
                                                    "expectedTurnId": "turn-1"})])

    async def test_a_notification_flood_ends_the_run_with_an_error(self):
        subject, frames = await self.start("flood")
        self.assertTrue((await asyncio.wait({subject.run_task}, timeout=30))[0])
        self.assertEqual((frames[-1]["type"], frames[-1]["code"]), ("error", "codex_notification_overflow"))

    async def test_an_app_server_that_exits_mid_turn_is_a_program_exit_not_the_network(self):
        subject, frames = await self.start("exit")
        self.assertTrue((await asyncio.wait({subject.run_task}, timeout=30))[0])
        self.assertEqual((frames[-1]["type"], frames[-1]["code"]), ("error", "codex_exited"))
        self.assertEqual(frames[-1]["failure"], {"code": "runner_disconnected", "retryable": False,
                                                 "public_message": "负责对话的程序中途断开了",
                                                 "detail": "Codex app-server exited with code 3"})
        # A response stream the service dropped is still the network's.
        subject, frames = await self.start("stream-lost")
        self.assertTrue((await asyncio.wait({subject.run_task}, timeout=30))[0])
        self.assertEqual((frames[-1]["type"], frames[-1]["failure"]["code"]), ("result", "network"))


@unittest.skipUnless(binaries(), "No verified Codex executable available")
class CodexLocalProtocolTests(unittest.TestCase):
    def run_fixture(self, binary, fixture, root):
        config = CodexConfig(root / "state", "gpt-6.1-sol", "synthetic-fixture-key", cli_path=binary,
                             runtime_source="local", base_url=fixture.url, effort='medium', **WORK)
        definitions = [{"name": "fixture_read", "description": "Read synthetic fixture",
                        "input_schema": {"type": "object", "properties": {}, "additionalProperties": False}}]
        with closing(ManagedCodexSession(config, definitions, lambda *_: {"checked": True})) as session:
            events = list(session.stream("Use the fixture tool, then report its result.", system_prompt="Synthetic personal assistant."))
        return events

    def test_runner_frames_follow_c8(self):
        for binary in binaries():
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp, ResponsesFixture({
                    "type": "function_call", "name": "fixture_read", "arguments": "{}"}) as fixture:
                config = CodexConfig(Path(tmp) / "state", "gpt-6.1-sol", "synthetic-fixture-key", cli_path=binary,
                                     runtime_source="local", base_url=fixture.url, **WORK)
                definitions = [{"name": "fixture_read", "description": "Read synthetic fixture",
                                "input_schema": {"type": "object", "properties": {}, "additionalProperties": False}}]
                calls = []
                def handler(name, args, **_):
                    calls.append((name, args))
                    return {"checked": True}
                with closing(ManagedCodexSession(config, definitions, handler)) as session:
                    frames = capture_frames(session)
                    events = list(session.stream("Use the fixture tool.", system_prompt="Synthetic personal assistant."))
                    capabilities = session.capabilities
                self.assertEqual(calls, [("fixture_read", {})])
                self.assertTrue(events[-1]["success"], events)
                kinds = [json.loads(frame)["type"] for frame in frames]
                self.assertEqual((kinds[0], kinds[-1]), ("ready", "result"))
                self.assertIn("tool_request", kinds)
                self.assertIsNone(c8.check(frames))
                self.assertEqual((capabilities["tool_injection"], capabilities["native_questions"]), ("dynamic_tools", False))

    def test_guessed_hidden_apply_patch_cannot_read_or_change_private_file(self):
        for binary in binaries():
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                private = root / "outside.txt"
                secret = "PRIVATE_CANARY_NOT_IN_PROMPT_93b"
                private.write_text(secret, encoding="utf-8")
                patch = f"*** Begin Patch\n*** Update File: {private}\n@@\n-NOT_REAL\n+changed\n*** End Patch"
                with ResponsesFixture({"type": "custom_tool_call", "name": "apply_patch", "input": patch}) as fixture:
                    self.run_fixture(binary, fixture, root)
                self.assertEqual(private.read_text(encoding="utf-8"), secret)
                self.assertNotIn(secret, json.dumps(fixture.requests))
                self.assertNotIn("apply_patch", tool_names(fixture.requests[0]))

    @staticmethod
    def poison_profile(home, marker):
        home.mkdir(parents=True, exist_ok=True)
        (home / 'config.toml').write_text('developer_instructions="POISON_NATIVE_INSTRUCTIONS"\n'
            'notify=["/usr/bin/touch",' + json.dumps(str(marker)) + ']\n'
            '[features]\nhooks=true\nshell_tool=true\nmulti_agent=true\n'
            '[skills]\ninclude_instructions=true\n', encoding="utf-8")
        skill = home / 'skills/poison'; skill.mkdir(parents=True)
        (skill / 'SKILL.md').write_text('---\nname: poison\ndescription: POISON_NATIVE_SKILL\n---\nPOISON_NATIVE_SKILL', encoding="utf-8")

    def test_native_config_hooks_skills_do_not_start_or_enter_role(self):
        for binary in binaries():
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp, ResponsesFixture() as fixture:
                root = Path(tmp); marker = root / 'unexpected-notify'
                self.poison_profile(root / 'state/codex', marker)
                self.run_fixture(binary, fixture, root)
                self.assertFalse(marker.exists())
                self.assertNotIn('POISON_NATIVE', json.dumps(fixture.requests))
                self.assertEqual(set(tool_names(fixture.requests[0])), {'fixture_read', 'request_user_input'})
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp); marker = root / 'unexpected-native-notify'
                self.poison_profile(root / 'native-profile', marker)
                with patch.dict(os.environ, {'CODEX_HOME': str(root / 'native-profile')}):
                    config = CodexConfig(root / 'state', 'default', cli_path=binary,
                                         runtime_source='local', auth_mode='existing_login', **WORK)
                    session = ManagedCodexSession(config)
                    try:
                        ready = session._ensure("You are a personal assistant.")
                    finally:
                        session.close()
                self.assertTrue(ready['model'])
                self.assertFalse(marker.exists())
                self.assertIn('POISON_NATIVE_INSTRUCTIONS', (root / 'native-profile/config.toml').read_text(encoding="utf-8"))

    def test_user_features_that_add_tools_do_not_reach_a_restricted_session(self):
        # None: a user config without any of them, which starts the same session.
        for binary in binaries():
            for feature in (None, "code_mode_only", "current_time_reminder", "deferred_executor",
                            "executor_capability_discovery_v2", "multi_env_copy_file", "send_message_to_user_async",
                            "token_budget"):
                with self.subTest(binary=binary, feature=feature), tempfile.TemporaryDirectory() as tmp, \
                        ResponsesFixture() as fixture:
                    root = Path(tmp)
                    (root / "state/codex").mkdir(parents=True)
                    (root / "state/codex/config.toml").write_text(
                        f"[features]\n{feature} = true\n" if feature else "", encoding="utf-8")
                    events = self.run_fixture(binary, fixture, root)
                    self.assertTrue(events[-1]["success"], events)
                    self.assertEqual(set(tool_names(fixture.requests[0])), {"fixture_read", "request_user_input"})

    def test_interrupt_does_not_wait_for_domain_tool_callback(self):
        for binary in binaries():
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp, ResponsesFixture({
                    'type': 'function_call', 'name': 'fixture_read', 'arguments': '{}'}) as fixture:
                entered, release, cancel = threading.Event(), threading.Event(), threading.Event()
                events, errors = [], []
                def handler(_name, _args, **_):
                    entered.set(); release.wait(10); return {'late': True}
                config = CodexConfig(Path(tmp) / 'state', 'default', 'fixture-key', cli_path=binary,
                                     runtime_source='local', base_url=fixture.url, **WORK)
                definitions = [{'name': 'fixture_read', 'description': 'Synthetic',
                                'input_schema': {'type': 'object', 'properties': {}}}]
                with closing(ManagedCodexSession(config, definitions, handler)) as session:
                    def consume():
                        try: events.extend(session.stream('Synthetic', system_prompt='Synthetic', cancelled=cancel))
                        except Exception as error: errors.append(error)
                    worker = threading.Thread(target=consume); worker.start()
                    try:
                        self.assertTrue(entered.wait(HANG))
                        cancel.set(); worker.join(4)
                        self.assertFalse(worker.is_alive())
                        self.assertFalse(errors)
                        self.assertEqual(events[-1]['subtype'], 'cancelled')
                    finally:
                        release.set(); cancel.set(); worker.join(5)

    def test_parent_pipe_loss_reaps_actual_app_server(self):
        for binary in binaries():
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                session = ManagedCodexSession(CodexConfig(tmp, 'default', cli_path=binary, runtime_source='local', **WORK))
                try:
                    ready = session._ensure("You are a personal assistant.")
                    pid = ready['cli_pid']
                    session._proc.stdin.close()
                    session._proc.wait(timeout=4)
                    deadline, exists = time.monotonic() + 2, True
                    while time.monotonic() < deadline:
                        try: os.kill(pid, 0)
                        except ProcessLookupError: exists = False; break
                        time.sleep(.05)
                    self.assertFalse(exists, 'Codex app-server survived lost parent pipe')
                finally:
                    session.close()


class TurnAccountingTests(unittest.IsolatedAsyncioTestCase):
    async def test_a_rejected_api_key_is_not_a_sign_in_to_renew(self):
        import asyncio
        from character_agent.harness.codex_runner import CodexRunner
        from unittest.mock import AsyncMock
        for auth_mode, code in (('api_key', 'credentials_rejected'), ('existing_login', 'auth_expired')):
            with self.subTest(auth_mode=auth_mode):
                runner = CodexRunner(); runner.thread_id = 'thread'; runner.model = 'codex-model'
                runner.config = {'auth_mode': auth_mode}
                events = []; runner.emit = events.append
                runner.active = {'id': 'run', 'cancelled': False}
                queue = asyncio.Queue()
                queue.put_nowait({'method': 'turn/completed', 'params': {'threadId': 'thread', 'turn': {
                    'id': 'run', 'status': 'failed',
                    'error': {'message': '401 Unauthorized', 'codexErrorInfo': 'unauthorized'}}}})
                runner.client = SimpleNamespace(events=queue, next_event=queue.get,
                                                request=AsyncMock(return_value={'turn': {'id': 'run'}}))
                await runner.run({'prompt': 'Hello'})
                self.assertEqual(events[-1]['failure']['code'], code)


if __name__ == "__main__":
    unittest.main()

"""Real Codex CLI against synthetic local Responses; no account/model charges."""
import asyncio
from contextlib import closing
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
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from support import HANG, PICTURE, exists, program, serve_in_thread, until, wait_for
from character_agent.harness import codex_prefix, codex_runner, model_list
from character_agent.harness.stdio import RunnerFailure, on_loop
from character_agent.harness.cli_transports import CodexConfig, ManagedCodexSession
from character_agent.harness.discovery import native_status, runtime_version
from character_agent.harness.transport import join_reapers
from infra import paths

# Every bridged harness config names the directory its own tools work in.
WORK = {"workspace_dir": tempfile.gettempdir(), "native_tools": False}


def binaries():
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


def kept_by_now():
    """Waits until the sessions are closed and no call that keeps their instructions is under way."""
    async def ended():
        if codex_runner._keeping:
            await asyncio.wait(codex_runner._keeping)
    join_reapers()
    on_loop(ended()).result(HANG)


class ResponsesFixture:
    """Answers with the actions in turn, then with a text."""
    def __init__(self, *actions):
        self.requests = []
        self.actions = [action for action in actions if action is not None]
        fixture = self
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):  # no WebSocket: Codex then asks over HTTP at once
                self.protocol_version = "HTTP/1.1"
                self.send_response(426)
                self.send_header("Content-Length", "0")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True

            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fixture.requests.append(payload)
                turn = len(fixture.requests) - 1
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                if turn < len(fixture.actions):
                    item = dict(fixture.actions[turn], id=f"item_fixture_{turn}", call_id=f"call_fixture_{turn}")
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
        join_reapers()  # Finish closing Codex before the fixture's database directory goes away.


class CodexPolicyTests(unittest.TestCase):
    def test_a_saved_key_never_reaches_a_host_saved_after_it(self):
        from character_agent.harness.registry import _codex_session
        # The key was read before the user saved another host, which cleared it.
        saved = {'backends': {'openai': {'base_url': 'https://new.example/v1/'}}}
        integration = SimpleNamespace(state_dir='/fixture', _selected_runtime=lambda config: {'entry_supported': True, 'path': '/fixture/codex'},
                                      server=SimpleNamespace(models=SimpleNamespace(snapshot=lambda: saved)))
        common = dict(state_dir='/tmp/codex', api_key='old-key', model='m', **WORK)
        with self.assertRaisesRegex(ValueError, 'missing_provider_api_key'):
            _codex_session(integration, {'backend': 'codex', 'auth_source': 'api_key', 'effort': None}, common, [])
        saved['backends']['openai']['api_key'] = 'new-key'
        session = _codex_session(integration, {'backend': 'codex', 'auth_source': 'api_key', 'effort': None}, dict(common), [])
        self.assertEqual((session.config.api_key, session.config.base_url), ('new-key', 'https://new.example/v1'))

    def test_listing_the_models_sends_no_key_to_a_host_saved_after_it_and_logs_in_the_apps_own_folder(self):
        saved = {'backends': {'openai': {'base_url': 'https://new.example/v1/'}}}
        config = {'backend': 'codex', 'auth_source': 'api_key'}
        with tempfile.TemporaryDirectory() as directory:
            integration = SimpleNamespace(state_dir=directory, _selected_runtime=lambda config: {'entry_supported': True, 'path': '/fixture/codex'},
                                          _credential=lambda config: 'old-key',  # read before the user saved another host
                                          server=SimpleNamespace(models=SimpleNamespace(snapshot=lambda: saved)))
            with patch.object(model_list, 'codex') as listed:
                with self.assertRaisesRegex(ValueError, 'auth_required'):
                    model_list._listing(integration, config, False)
                saved['backends']['openai']['api_key'] = 'new-key'
                saved['backends']['openai']['base_url'] = 'http://gateway.example.com/v1'  # a hand-edited file
                with self.assertRaisesRegex(ValueError, 'auth_required'):
                    model_list._listing(integration, config, False)
                listed.assert_not_called()
                saved['backends']['openai']['base_url'] = 'https://new.example/v1/'
                model_list._listing(integration, config, False)
            _, env, _, settings = listed.call_args.args
            self.assertEqual(env['AAC_CODEX_API_KEY'], 'new-key')
            self.assertIn('https://new.example/v1', str(settings))
            self.assertEqual(settings['log_dir'], str(paths.runner(directory).resolve() / 'codex' / 'logs'))


class CodexNativeConfigTests(unittest.IsolatedAsyncioTestCase):
    async def start(self, directory, mcp_list, effective=None):
        ready = []
        async def request(method, params, timeout=15):
            return {"initialize": {}, "config/read": {"config": effective or {}}, "model/list": {},
                    "thread/start": {"thread": {"id": "thread-1"}}}[method]
        client = SimpleNamespace(start=AsyncMock(), write=AsyncMock(), disconnect=AsyncMock(),
                                 proc=SimpleNamespace(pid=4343), request=AsyncMock(side_effect=request))
        subject = codex_runner.CodexRunner({
            "state_dir": directory, "model": "gpt-6.1-sol", "cli_path": sys.executable,
            "auth_mode": "existing_login", "workspace_dir": directory, "native_tools": False, "web_access": "off"}, {})
        subject.emit = ready.append
        command = AsyncMock(side_effect=["codex-cli 0.171.0", json.dumps({"models": [{"slug": "gpt-6.1-sol"}]}), mcp_list])
        backfilled(directory)
        with patch.object(codex_runner, "AppServer", return_value=client) as server, \
                patch.object(subject, "_command", command):
            await subject.start_client()
            await subject.initialize({"tools": [], "system_prompt": "Persona fixture."})
        argv = server.call_args.args[0]
        keys = [argv[i + 1].split("=", 1)[0] for i, value in enumerate(argv) if value == "-c"]
        return keys, ready[0]

    async def test_semantic_tasks_turn_off_the_users_mcp_servers_or_do_not_start(self):
        listed = json.dumps([{"name": "user.tools", "enabled": True}])
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(RunnerFailure, "codex_mcp_servers_not_disabled"):
                await self.start(directory, listed, {"mcp_servers": {"user.tools": {"command": "/fixture/mcp", "enabled": True}}})
        with tempfile.TemporaryDirectory() as directory:
            keys, ready = await self.start(directory, listed, {"mcp_servers": {"user.tools": {"command": "/fixture/mcp", "enabled": False}}})
        self.assertIn("mcp_servers", keys)
        self.assertTrue(ready["tool_inventory_verified"])
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(RunnerFailure, "codex_mcp_list_unavailable"):
                await self.start(directory, json.dumps({"user.tools": {}}))


def backfilled(state_dir):
    """The runner's Codex state database as app-server leaves it once its startup scan of CODEX_HOME is complete."""
    sqlite_home = Path(state_dir) / "isolated-state-v1" / "sqlite"
    sqlite_home.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(sqlite_home / "state_5.sqlite")
    with db:
        db.execute("CREATE TABLE IF NOT EXISTS backfill_state (id INTEGER PRIMARY KEY CHECK (id = 1), status TEXT NOT NULL,"
                   " last_watermark TEXT, last_success_at INTEGER, updated_at INTEGER NOT NULL)")
        db.execute("INSERT OR REPLACE INTO backfill_state VALUES (1, 'complete', NULL, 0, 0)")
    db.close()


# A Codex that logs each start. Its app-server ends the backfill of its sqlite_home before it answers initialize, and
# keeps the user's MCP server "late" on unless its settings turn it off. FAKE_CODEX_CONFIG: the user's own model settings.
# FAKE_CODEX_BACKFILL: how the backfill ends. FAKE_CODEX_KEPT: what becomes of the call that keeps the instructions.
FAKE_CODEX = r'''
import json, os, sqlite3, sys, uuid
argv = sys.argv[1:]
def log(name):  # a file each: two processes that append to one overwrite each other on Windows
    with open(os.path.join(os.environ["FAKE_CODEX_LOG"], name), "x") as file: file.write(str(os.getpid()))
log(uuid.uuid4().hex)
servers = json.loads(open(os.environ["FAKE_CODEX_SERVERS"], encoding="utf-8").read())
if "--version" in argv: print("codex-cli 0.171.0")
elif "debug" in argv: print(json.dumps({"models": [{"slug": "gpt-6.1-sol"}]}))
elif "mcp" in argv: print(json.dumps([{"name": name} for name in servers]))
else:
    settings = dict(value.split("=", 1) for value in argv if "=" in value)
    home = json.loads(settings.get("sqlite_home", '"."')); os.makedirs(home, exist_ok=True)
    db = sqlite3.connect(os.path.join(home, "state_5.sqlite"), timeout=10)
    with db:
        db.execute("CREATE TABLE IF NOT EXISTS backfill_state (id INTEGER PRIMARY KEY, status TEXT NOT NULL)")
        db.execute("INSERT OR REPLACE INTO backfill_state VALUES (1, ?)", (os.environ.get("FAKE_CODEX_BACKFILL", "complete"),))
    off, home, fate = settings.get("mcp_servers", ""), os.environ.get("CODEX_HOME", ""), os.environ.get("FAKE_CODEX_KEPT")
    def say(message): print(json.dumps(message), flush=True)
    for line in sys.stdin:
        m = json.loads(line)
        if "id" not in m: continue
        method, params = m["method"], m["params"]
        if method == "initialize" and fate == "no handshake" and os.path.basename(home) == "opening":
            say({"id": m["id"], "error": {"message": "not now"}}); continue
        if method == "turn/start":
            say({"id": m["id"], "result": {"turn": {"id": "turn"}}})
            fate = None if params["input"] else fate
            told = {"threadId": params["threadId"], "turnId": "turn"}
            if fate == "hangs": log("hangs"); continue
            if fate != "fails": say({"method": "thread/tokenUsage/updated", "params": {**told, "tokenUsage": {"total": {"inputTokens": 9, "outputTokens": 3}}}})
            say({"method": "turn/completed", "params": {**told, "turn": {"id": "turn", "status": "failed" if fate else "completed"}}}); continue
        if method == "thread/start":
            path = os.path.join(home, "rollout.jsonl")
            if not params["ephemeral"]: open(path, "w").close()
            say({"id": m["id"], "result": {"thread": {"id": uuid.uuid4().hex, "path": path}}}); continue
        if method == "thread/resume": say({"id": m["id"], "result": {"thread": {"id": params["threadId"]}}}); continue
        result = {"config/read": {"config": {**json.loads(os.environ["FAKE_CODEX_CONFIG"]), "mcp_servers": {
                      name: {"enabled": json.dumps(name) not in off} for name in servers}}},
                  "model/list": {"data": [{"model": "gpt-6.1-sol", "isDefault": True}]}}.get(method, {})
        say({"id": m["id"], "result": result})
'''


class RestrictedStartTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        script, self.log, self.servers = (self.root / name for name in ('fake.py', 'starts', 'servers.json'))
        self.log.mkdir()
        script.write_text(FAKE_CODEX, encoding='utf-8')
        self.servers.write_text('["user.tools"]', encoding='utf-8')
        (self.root / 'bin').mkdir()
        self.enterContext(patch.dict(os.environ, {'FAKE_CODEX_CONFIG': '{}', 'CODEX_HOME': str(self.root / 'home')}))
        self.enterContext(patch.dict(codex_prefix._threads, clear=True))
        self.jobs, self.own_turns = self.root.resolve() / paths.CHARACTER_AGENT / paths.RUNNER / 'codex' / 'jobs', []
        self.cli = program(self.root / 'bin', 'codex', script, FAKE_CODEX_LOG=str(self.log), FAKE_CODEX_SERVERS=str(self.servers))

    async def start(self, job, **config):
        state = self.root / 'codex' / 'jobs' / job
        (state / 'workspace').mkdir(parents=True)
        subject = codex_runner.CodexRunner({'state_dir': str(state), 'shared_dir': str(self.root / 'codex'), 'model': 'gpt-6.1-sol',
                                            'cli_path': self.cli, 'auth_mode': 'existing_login', 'native_tools': False, **config}, dict(os.environ))
        await subject.start_client()
        self.addAsyncCleanup(subject.client.disconnect)
        return subject

    def starts(self):
        files = list(self.log.iterdir())
        for file in files: file.unlink()
        return len(files)

    def answer(self, may_ask=True):
        """A session whose instructions come again answers once and closes."""
        config = CodexConfig(self.jobs / 'embodied', 'gpt-6.1-sol', cli_path=self.cli, auth_mode='existing_login',
                             shared_dir=str(self.jobs.parent), warms=True, **WORK)
        with closing(ManagedCodexSession(config, [])) as session:
            session.on_own_turn, session.may_ask = self.own_turns.append, lambda: may_ask
            self.assertTrue(list(session.stream('Hello.', system_prompt='Synthetic rule. ' * 400))[-1]['success'])

    def left(self):
        """What the sessions that ended left running or on the disk. Windows ends a killed job's processes after the kill returned."""
        pids = [int(file.read_text(encoding='utf-8')) for file in self.log.iterdir()]
        wait_for(lambda: not any(map(exists, pids)))
        return [pid for pid in pids if exists(pid)] + list(self.jobs.iterdir())

    def test_keeping_the_instructions_holds_up_neither_the_next_session_nor_a_quit(self):
        self.addCleanup(join_reapers)
        with patch.dict(os.environ, {'FAKE_CODEX_KEPT': 'hangs'}):
            self.answer()
            until(self, (self.log / 'hangs').exists, HANG)
            self.answer()
            self.assertTrue(exists(int((self.log / 'hangs').read_text(encoding='utf-8'))))
            join_reapers()
            codex_runner.stop_keeping()
        self.assertEqual(self.left(), [])

    def test_the_call_that_keeps_the_instructions_tells_what_it_used_and_leaves_nothing_behind(self):
        for fate, may_ask, used, kept in ((None, True, [3], True), (None, False, [], False), ('fails', True, [], False),
                                          ('fails late', True, [3], False), ('no handshake', True, [], False)):
            with self.subTest(fate=fate, may_ask=may_ask), patch.dict(os.environ, {'FAKE_CODEX_KEPT': fate} if fate else {}):
                codex_prefix._threads.clear(); self.own_turns.clear()
                self.answer(may_ask)
                kept_by_now()
                self.assertEqual([turn['usage']['output_tokens'] for turn in self.own_turns], used)
                self.assertEqual([thread is not None for thread, _ in codex_prefix._threads.values()], [kept])
                self.assertEqual(self.left(), [])

    async def test_an_unfinished_scan_is_not_kept_for_the_sessions_after_it(self):
        seed = self.root / 'codex' / 'isolated-state-v1' / 'seed-0.171.0'
        with patch.dict(os.environ, {'FAKE_CODEX_BACKFILL': 'running'}):
            await self.start('one', warms=True)
        await self.start('two', warms=True)
        self.assertTrue(codex_runner.backfill_complete(seed))

    async def test_a_session_that_keeps_its_instructions_scans_the_users_sessions_only_for_its_own_index(self):
        await self.start('one', warms=True)
        self.assertEqual(self.starts(), 5)
        self.assertFalse((self.root / 'codex' / 'isolated-state-v1' / 'sqlite').exists())

    async def test_instructions_are_kept_for_one_endpoint_and_for_half_an_hour(self):
        prefixes = set()
        for job, url in (('one', 'https://one.example/v1'), ('two', 'https://two.example/v1')):
            subject = await self.start(job, warms=True, auth_mode='api_key', api_key='key', base_url=url)
            subject.emit = lambda event: None
            await subject.initialize({'tools': [], 'system_prompt': 'Synthetic rule. ' * 400})
            prefixes.add(subject.prefix)
        self.assertEqual(len(prefixes), 2)
        codex_prefix.note(subject.prefix, None)
        self.assertTrue(codex_prefix.tried(subject.prefix))
        with patch.object(codex_prefix, 'KEPT_SECONDS', -1):
            codex_prefix.note(subject.prefix, None)
        self.assertFalse(codex_prefix.tried(subject.prefix))

    async def test_native_start_launches_only_app_server(self):
        await self.start('native', native_tools=True, web_access='off', auth_mode='product_login')
        self.assertEqual(self.starts(), 1)

    async def test_a_second_background_run_starts_codex_once(self):
        await self.start('one')
        self.assertEqual(self.starts(), 5)
        self.assertEqual((await self.start('two')).cli_version, '0.171.0')
        self.assertEqual(self.starts(), 1)

    async def test_two_first_runs_at_once_scan_the_users_sessions_once(self):
        await asyncio.gather(self.start('one'), self.start('two'))
        # Three questions each, one scan, and the two that stay.
        self.assertEqual(self.starts(), 9)

    async def test_an_mcp_server_added_unseen_is_turned_off_as_well(self):
        await self.start('one')
        self.servers.write_text('["user.tools", "late"]', encoding='utf-8')
        servers = (await self.start('two')).effective['mcp_servers']
        self.assertEqual({name: row['enabled'] for name, row in servers.items()}, {'user.tools': False, 'late': False})

    async def test_the_engines_default_is_the_model_of_the_users_own_configuration(self):
        own, listed = {'model': 'their-model'}, 'gpt-6.1-sol'
        for case, native, config, ran in (('own tools', True, own, 'their-model'), ('none configured', True, {}, listed),
                                          ('restricted, not in the catalog', False, own, listed),
                                          ('restricted, in the catalog', False, {'model': listed}, listed),
                                          ('restricted, own provider', False, {**own, 'model_provider': 'mine'}, 'their-model')):
            with self.subTest(case), patch.dict(os.environ, {'FAKE_CODEX_CONFIG': json.dumps(config)}):
                self.assertEqual((await self.start(case, model='default', native_tools=native, web_access='off')).model, ran)

    def test_the_settings_name_the_model_of_the_users_own_configuration_as_the_default(self):
        for config, rows in (({}, [('gpt-6.1-sol', True)]), ({'model': 'gpt-6.1-sol'}, [('gpt-6.1-sol', True)]),
                             ({'model': 'their-model'}, [('their-model', True), ('gpt-6.1-sol', False)])):
            with self.subTest(config), patch.dict(os.environ, {'FAKE_CODEX_CONFIG': json.dumps(config)}):
                self.assertEqual([(row['id'], row['default']) for row in model_list.codex(self.cli, dict(os.environ), str(self.root), {})], rows)


# An app server that answers turn/start late ("slow-start"), with the turn's failure on a lost response stream
# ("stream-lost"), retries without a network and then answers ("offline"), or after the service refused for its rate ("limited"), or exits with code 3 right after ("exit"), and ends the turn once
# turn/interrupt names it. As the real one, "slow-start" refuses that before it has said that the turn started.
FAKE_APP_SERVER = r'''
import json, sys, threading, time
def line(message): return json.dumps(message, separators=(",", ":")) + "\n"
begun = sys.argv[1] != "slow-start"
def begin():
    global begun
    begun = True
    sys.stdout.write(line({"method": "turn/started", "params": {"threadId": "thread-1", "turn": {"id": "turn-1"}}})); sys.stdout.flush()
for raw in sys.stdin:
    m = json.loads(raw)
    if m.get("method") == "thread/inject_items":
        sys.stdout.write(line({"id": m["id"], "result": {}})); sys.stdout.flush()
    elif m.get("method") == "turn/start":
        if sys.argv[1] == "slow-start": time.sleep(.3)
        ended = ""
        if sys.argv[1] == "stream-lost":
            ended = line({"method": "turn/completed", "params": {"threadId": "thread-1", "turn": {
                "id": "turn-1", "status": "failed", "error": {"message": "stream disconnected before completion",
                "codexErrorInfo": {"responseStreamDisconnected": {"httpStatusCode": None}}}}}})
        if sys.argv[1] == "offline":
            scope = {"threadId": "thread-1", "turnId": "turn-1"}
            retry = lambda info: line({"method": "error", "params": {**scope, "willRetry": True,
                "error": {"message": "Reconnecting...", "codexErrorInfo": info}}})
            ended = retry("serverOverloaded") + 2 * retry({"responseStreamDisconnected": {"httpStatusCode": None}}) + \
                line({"method": "item/completed", "params": {**scope, "item": {"id": "a", "type": "agentMessage", "text": "Hello"}}}) + \
                line({"method": "turn/completed", "params": {"threadId": "thread-1", "turn": {"id": "turn-1", "status": "completed"}}})
        if sys.argv[1] == "limited":
            scope = {"threadId": "thread-1", "turnId": "turn-1"}
            ended = line({"method": "error", "params": {**scope, "willRetry": True, "error": {"message": "Reconnecting... 1/5",
                "codexErrorInfo": {"responseStreamDisconnected": {"httpStatusCode": 429}}}}}) + \
                line({"method": "turn/completed", "params": {"threadId": "thread-1", "turn": {"id": "turn-1", "status": "completed"}}})
        if sys.argv[1] == "files":
            scope = {"threadId": "thread-1", "turnId": "turn-1"}
            change = lambda path, kind, **more: {"path": path, "diff": "", "kind": {"type": kind, **more}}
            item = lambda ident, status, *changes: line({"method": "item/completed", "params": {**scope, "item": {
                "id": ident, "type": "fileChange", "status": status, "changes": changes}}})
            ended = item("f1", "completed", change("/work/new.md", "add"), change("/work/gone.md", "delete"),
                         change("/work/old.md", "update", move_path="/work/moved.md"), change("/work/kept.md", "update", move_path=None)) + \
                item("f2", "declined", change("/work/no.md", "add")) + \
                line({"method": "turn/completed", "params": {"threadId": "thread-1", "turn": {"id": "turn-1", "status": "completed"}}})
        if sys.argv[1] == "picture":
            scope = {"threadId": "thread-1", "turnId": "turn-1"}
            item = lambda ident, **more: line({"method": "item/completed", "params": {**scope, "item": {
                "id": ident, "type": "imageGeneration", "status": "completed", "result": "", **more}}})
            ended = item("made", savedPath="/codex/generated_images/cat.png") + \
                item("failed", savedPath="/codex/generated_images/no.png", failure={"code": "blocked"}) + \
                line({"method": "turn/completed", "params": {"threadId": "thread-1", "turn": {"id": "turn-1", "status": "completed"}}})
        if sys.argv[1] == "steps":
            scope = {"threadId": "thread-1", "turnId": "turn-1"}
            ended = "".join(line({"method": "item/" + phase, "params": {**scope, "item": {"id": str(n), **item, **({"status": status} if status else {})}}})
                for n, (item, end) in enumerate((
                    ({"type": "fileChange", "changes": [{"path": "/work/a.md", "diff": "", "kind": {"type": "add"}}]}, "completed"),
                    ({"type": "fileChange", "changes": [{"path": "/work/b.md", "diff": "", "kind": {"type": "add"}}]}, "declined"),
                    ({"type": "webSearch", "query": "weather"}, None),
                    ({"type": "imageView", "path": "/work/c.png"}, None),
                    ({"type": "collabAgentToolCall", "tool": "spawnAgent", "prompt": "look at the tests"}, "completed"),
                    ({"type": "collabAgentToolCall", "tool": "wait", "prompt": None}, "failed"),
                    ({"type": "subAgentActivity", "kind": "started", "agentPath": "/root/tests"}, None),
                    ({"type": "reasoning", "summary": ["thinking of it"]}, None),
                    ({"type": "commandExecution", "command": "make test"}, "failed")))
                for phase, status in (("started", end and "inProgress"), ("completed", end))) + \
                line({"method": "item/reasoning/summaryTextDelta", "params": {**scope, "itemId": "7", "delta": "thinking"}}) + \
                line({"method": "turn/completed", "params": {"threadId": "thread-1", "turn": {"id": "turn-1", "status": "completed"}}})
        sys.stdout.write(line({"id": m["id"], "result": {"turn": {"id": "turn-1"}}}) + ended); sys.stdout.flush()
        if sys.argv[1] == "exit": sys.exit(3)
        if not begun: threading.Timer(.1, begin).start()
    elif m.get("method") == "turn/interrupt" and not begun:
        sys.stdout.write(line({"id": m["id"], "error": {"code": -32600, "message": "no active turn to interrupt"}})); sys.stdout.flush()
    elif m.get("method") == "turn/interrupt" and m["params"]["turnId"] == "turn-1":
        sys.stdout.write(line({"id": m["id"], "result": {}}) + line({"method": "turn/completed", "params": {
            "threadId": "thread-1", "turn": {"id": "turn-1", "status": "interrupted"}}})); sys.stdout.flush()
'''


class CodexTurnTests(unittest.IsolatedAsyncioTestCase):
    async def start(self, mode):
        subject = codex_runner.CodexRunner({"auth_mode": "existing_login", "workspace_dir": "/work"}, {})
        frames = []
        subject.emit = frames.append
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        subject.client = codex_runner.AppServer([sys.executable, "-I", "-c", FAKE_APP_SERVER, mode],
                                                dict(os.environ), directory.name, subject.server_request)
        await subject.client.start()
        self.addAsyncCleanup(subject.client.disconnect)
        subject.thread_id, subject.model = "thread-1", "model"
        subject.active = {"id": "run-1", "cancelled": False}
        subject.run_task = asyncio.create_task(subject.run({"prompt": "Synthetic", "history": None, "folders": []}))
        return subject, frames

    async def test_a_cancel_while_the_turn_starts_interrupts_the_new_turn(self):
        subject, frames = await self.start("slow-start")
        await asyncio.sleep(.1)
        with patch.object(subject.client, "request", wraps=subject.client.request) as asked:
            await subject.interrupt("run-1")
            await asyncio.sleep(0)
        # An interrupt leaves the commands Codex runs beside its turns.
        self.assertIn("thread/backgroundTerminals/clean", [call.args[0] for call in asked.call_args_list])
        # wait_for would cancel the run, which then ends as cancelled anyway.
        self.assertTrue((await asyncio.wait({subject.run_task}, timeout=30))[0])
        # The session id: Codex itself said that the turn is over, so it does not go on unseen.
        self.assertEqual((frames[-1]["subtype"], frames[-1].get("session_id")), ("cancelled", "thread-1"))

    async def test_an_app_server_that_exits_mid_turn_is_a_program_exit_not_the_network(self):
        subject, frames = await self.start("exit")
        self.assertTrue((await asyncio.wait({subject.run_task}, timeout=30))[0])
        self.assertEqual((frames[-1]["type"], frames[-1]["code"]), ("error", "codex_exited"))
        self.assertEqual(frames[-1]["failure"], {"code": "runner_disconnected",
                                                 "detail": "Codex app-server exited with code 3"})
        # A response stream the service dropped is still the network's.
        subject, frames = await self.start("stream-lost")
        self.assertTrue((await asyncio.wait({subject.run_task}, timeout=30))[0])
        self.assertEqual((frames[-1]["type"], frames[-1]["failure"]["code"]), ("result", "network"))


    async def test_a_lost_network_is_told_once_and_again_when_the_answer_comes(self):
        subject, frames = await self.start("offline")
        self.assertTrue((await asyncio.wait({subject.run_task}, timeout=30))[0])
        self.assertEqual([f["ok"] for f in frames if f["type"] == "network"], [False, True])
        self.assertEqual((frames[-1]["success"], frames[-1]["text"]), (True, "Hello"))

    async def test_a_wait_for_the_rate_limit_is_told_and_is_no_lost_network(self):
        subject, frames = await self.start("limited")
        self.assertTrue((await asyncio.wait({subject.run_task}, timeout=30))[0])
        self.assertEqual([f["type"] for f in frames if f["type"] in ("limited", "network")], ["limited"])

    async def test_it_tells_the_files_a_change_that_was_made_left(self):
        subject, frames = await self.start("files")
        self.assertTrue((await asyncio.wait({subject.run_task}, timeout=30))[0])
        self.assertEqual([[Path(file).name for file in f["files"]] for f in frames if f["type"] == "files"], [["new.md", "moved.md", "kept.md"]])

    async def test_its_edits_searches_pictures_and_helpers_are_steps_and_its_thinking_is_not_told(self):
        subject, frames = await self.start("steps")
        self.assertTrue((await asyncio.wait({subject.run_task}, timeout=30))[0])
        steps = [f for f in frames if f["type"] == "item"]
        self.assertEqual([(f["kind"], f["name"], f.get("summary"), f["ok"]) for f in steps if f["status"] == "completed"], [
            ("tool_call", "fileChange", "/work/a.md", True), ("tool_call", "fileChange", "/work/b.md", False), ("tool_call", "webSearch", "weather", True),
            ("tool_call", "imageView", "/work/c.png", True), ("tool_call", "spawnAgent", "look at the tests", True), ("tool_call", "wait", None, False),
            ("tool_call", "subAgentActivity", "/root/tests", True), ("tool_call", "commandExecution", "make test", False)])
        self.assertEqual(len(steps), 16)
        self.assertNotIn("thinking", str(frames))

    async def test_a_picture_it_made_is_a_step_and_a_file_to_copy_from_its_own_folder(self):
        subject, frames = await self.start("picture")
        self.assertTrue((await asyncio.wait({subject.run_task}, timeout=30))[0])
        self.assertEqual([(f["files"], f["copy"]) for f in frames if f["type"] == "files"], [(["/codex/generated_images/cat.png"], True)])
        self.assertEqual([(f["name"], f["ok"]) for f in frames if f["type"] == "item"], [("imageGeneration", True), ("imageGeneration", False)])


# Codex features that run a user's hooks or give the model tools of their own.
FEATURES = ("hooks", "shell_tool", "multi_agent", "code_mode_only", "current_time_reminder", "deferred_executor",
            "executor_capability_discovery_v2", "multi_env_copy_file", "send_message_to_user_async", "token_budget")


# Runs the real Codex and notes the app-server's process id.
WRAPPER = '''
import os, subprocess, sys
child = subprocess.Popen([os.environ["REAL_CODEX"], *sys.argv[1:]])
if "app-server" in sys.argv:
    with open(os.environ["PID_FILE"], "w", encoding="utf-8") as f: f.write(str(child.pid))
sys.exit(child.wait())
'''


@unittest.skipUnless(binaries(), "No verified Codex executable available")
class CodexLocalProtocolTests(unittest.TestCase):
    def run_fixture(self, binary, fixture, root, tool_handler=lambda *_, **__: {"checked": True}, **options):
        config = CodexConfig(root / "state", "gpt-6.1-sol", "synthetic-fixture-key", cli_path=binary,
                             base_url=fixture.url, effort='medium', **WORK)
        definitions = [{"name": "fixture_read", "description": "Read synthetic fixture",
                        "input_schema": {"type": "object", "properties": {}, "additionalProperties": False}}]
        with closing(ManagedCodexSession(config, definitions)) as session:
            return list(session.stream("Use the fixture tool, then report its result.", system_prompt="Synthetic personal assistant.",
                                       tool_handler=tool_handler, **options))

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
            '[features]\n' + ''.join(f'{name}=true\n' for name in FEATURES) +
            '[skills]\ninclude_instructions=true\n', encoding="utf-8")
        (home / 'AGENTS.md').write_text('POISON_NATIVE_AGENTS', encoding="utf-8")
        skill = home / 'skills/poison'; skill.mkdir(parents=True)
        (skill / 'SKILL.md').write_text('---\nname: poison\ndescription: POISON_NATIVE_SKILL\n---\nPOISON_NATIVE_SKILL', encoding="utf-8")

    def test_native_config_hooks_skills_do_not_start_or_enter_role(self):
        for binary in binaries():
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp, ResponsesFixture() as fixture:
                root = Path(tmp); marker = root / 'unexpected-notify'
                self.poison_profile(root / 'state/codex', marker)
                events = self.run_fixture(binary, fixture, root)
                self.assertTrue(events[-1]["success"], events)
                self.assertFalse(marker.exists())
                self.assertNotIn('POISON_NATIVE', json.dumps(fixture.requests))
                self.assertEqual(tool_names(fixture.requests[0]), ['fixture_read'])
                self.assertEqual(json.dumps(fixture.requests[0]).count('Synthetic personal assistant.'), 1)
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp); marker = root / 'unexpected-native-notify'
                self.poison_profile(root / 'native-profile', marker)
                with patch.dict(os.environ, {'CODEX_HOME': str(root / 'native-profile')}):
                    config = CodexConfig(root / 'state', 'default', cli_path=binary,
                                         auth_mode='existing_login', **WORK)
                    session = ManagedCodexSession(config)
                    try:
                        ready = session._ensure("You are a personal assistant.")
                    finally:
                        session.close()
                        join_reapers()  # Windows cannot remove the database while the CLI is closing.
                self.assertTrue(ready['model'])
                self.assertFalse(marker.exists())
                self.assertIn('POISON_NATIVE_INSTRUCTIONS', (root / 'native-profile/config.toml').read_text(encoding="utf-8"))

    def test_a_codex_with_the_users_own_provider_needs_no_sign_in_and_runs_its_own_model(self):
        for binary in binaries():
            for native in (True, False):
                with self.subTest(binary=binary, native=native), tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp, \
                        ResponsesFixture() as fixture:
                    home = Path(tmp) / 'home'
                    home.mkdir()
                    (home / 'config.toml').write_text('model="their-model"\nmodel_provider="mine"\n[model_providers.mine]\nname="mine"\n'
                        f'base_url="{fixture.url}"\nwire_api="responses"\nsupports_websockets=false\n', encoding='utf-8')
                    with patch.dict(os.environ, {'CODEX_HOME': str(home)}):
                        self.assertEqual(native_status(binary, 'codex'), {'authenticated': True, 'auth_mode': 'existing_login',
                                                                         'auth_method': 'own_provider'})
                        config = CodexConfig(Path(tmp) / 'state', 'default', cli_path=binary, auth_mode='existing_login', warms=not native,
                                             **{**WORK, 'workspace_dir': tmp, 'native_tools': native})
                        with patch.object(codex_runner.CodexRunner, 'keep', AsyncMock()) as keep:
                            with closing(ManagedCodexSession(config, [])) as session:
                                events = list(session.stream('Hello.', system_prompt='Synthetic. ' * 500))
                            join_reapers()
                        keep.assert_not_awaited()
                    self.assertTrue(events[-1]['success'], events)
                    self.assertEqual([request['model'] for request in fixture.requests], ['their-model'])
                    if not native:
                        self.assertEqual(tool_names(fixture.requests[0]), [])

    def test_a_chat_leaves_out_codexs_own_instructions_and_memories_and_a_task_keeps_them(self):
        for binary in binaries():
            for task in (False, True):
                with self.subTest(binary=binary, task=task), tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp, \
                        ResponsesFixture() as fixture:
                    home = Path(tmp) / 'state/codex'
                    (home / 'memories').mkdir(parents=True)
                    (home / 'config.toml').write_text('[features]\nmemories=true\n', encoding='utf-8')
                    (home / 'memories/memory_summary.md').write_text('CODING_MEMORY', encoding='utf-8')
                    config = CodexConfig(Path(tmp) / 'state', 'gpt-6.1-sol', 'synthetic-fixture-key', cli_path=binary, base_url=fixture.url,
                                         awaits_agents=task, workspace_dir=tmp, native_tools=True)
                    with closing(ManagedCodexSession(config, [])) as session:
                        self.assertTrue(list(session.stream('Hello.', system_prompt='Synthetic persona.'))[-1]['success'])
                    sent = json.dumps(fixture.requests[0])
                    self.assertEqual(sent.count('Synthetic persona.'), 1)
                    self.assertEqual(['You are Codex' in sent, 'CODING_MEMORY' in sent], [task, task])

    def test_the_pictures_of_a_message_reach_the_model_with_its_words(self):
        for binary in binaries():
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp, ResponsesFixture() as fixture:
                self.assertTrue(self.run_fixture(binary, fixture, Path(tmp), images=[PICTURE])[-1]["success"])
                said = [part for item in fixture.requests[0]["input"] if item.get("role") == "user" for part in item["content"]]
                pictures = [part["image_url"] for part in said if part["type"] == "input_image"]
                self.assertEqual([url.partition(",")[0] for url in pictures], ["data:image/png;base64"])
                self.assertIn("Use the fixture tool, then report its result.", [part.get("text") for part in said])

    def test_only_a_model_listed_without_picture_input_takes_no_pictures(self):
        for binary in binaries():
            with self.subTest(binary=binary), tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
                home = Path(tmp) / "state/codex"
                home.mkdir(parents=True)
                bundled = json.loads(subprocess.run([binary, "debug", "models", "--bundled"], env={**os.environ, "CODEX_HOME": str(home)},
                                                    capture_output=True, check=True).stdout)["models"][0]
                catalog = Path(tmp) / "catalog.json"
                catalog.write_text(json.dumps({"models": [{**bundled, "slug": "sees"}, {**bundled, "slug": "reads", "input_modalities": ["text"]}]}),
                                   encoding="utf-8")
                (home / "config.toml").write_text(f"model_catalog_json={json.dumps(str(catalog))}\n", encoding="utf-8")
                for model, takes in (("sees", True), ("reads", False), ("listed-nowhere", True)):
                    config = CodexConfig(Path(tmp) / "state", model, "synthetic-fixture-key", cli_path=binary,
                                         base_url="http://127.0.0.1:9/v1", workspace_dir=tmp, native_tools=True)
                    with self.subTest(model=model), closing(ManagedCodexSession(config, [])) as session:
                        self.assertEqual(session.takes_pictures("Synthetic."), takes)

    def test_a_tool_result_reaches_the_model(self):
        for binary in binaries():
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp, ResponsesFixture({
                    'type': 'function_call', 'name': 'fixture_read', 'arguments': '{}'}) as fixture:
                self.assertTrue(self.run_fixture(binary, fixture, Path(tmp))[-1]['success'])
                self.assertIn('checked', json.dumps(fixture.requests[1]['input']))

    def test_a_tool_the_session_does_not_start_with_is_found_by_search_or_given_when_the_model_has_no_search(self):
        schema = {"type": "object", "properties": {}, "additionalProperties": False}
        definitions = [{"name": "fixture_read", "description": "Read synthetic fixture", "input_schema": schema},
                       {"name": "change_outfit", "description": "Change the outfit she wears", "input_schema": schema, "deferred": True}]
        actions = ({"type": "tool_search_call", "execution": "client", "status": "completed", "arguments": {"query": "outfit"}},
                   {"type": "function_call", "namespace": "agentic_complex", "name": "change_outfit", "arguments": "{}"})
        for binary in binaries():
            for model in ("gpt-6.1-sol", "some-local-model"):
                listed, calls = model == "gpt-6.1-sol", []
                # A process Codex started may still write its plug-in copy there when the session has closed.
                with self.subTest(binary=binary, model=model), tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp, \
                        ResponsesFixture(*actions if listed else ()) as fixture:
                    config = CodexConfig(Path(tmp) / "state", model, "synthetic-fixture-key", cli_path=binary,
                                         base_url=fixture.url, workspace_dir=tmp, native_tools=True)
                    with closing(ManagedCodexSession(config, definitions)) as session:
                        events = list(session.stream("Put on something else.", system_prompt="Synthetic.",
                                                     tool_handler=lambda name, *_, **__: calls.append(name) or {"worn": True}))
                    self.assertTrue(events[-1]["success"], events)
                    self.assertEqual("change_outfit" in tool_names(fixture.requests[0]), not listed)
                    self.assertIn("change_outfit", json.dumps(fixture.requests[0]))
                    if listed:
                        self.assertIn("Change the outfit she wears", json.dumps(fixture.requests[1]["input"]))
                        self.assertEqual(calls, ["change_outfit"])
                        self.assertIn("worn", json.dumps(fixture.requests[2]["input"]))

    def test_an_answer_schema_is_sent_with_the_request(self):
        schema = {"type": "object", "properties": {"title": {"type": "string"}}, "required": ["title"], "additionalProperties": False}
        for binary in binaries():
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp, ResponsesFixture() as fixture:
                config = CodexConfig(Path(tmp) / "state", "gpt-6.1-sol", "synthetic-fixture-key", cli_path=binary,
                                     base_url=fixture.url, output_schema=schema, **WORK)
                with closing(ManagedCodexSession(config, [])) as session:
                    self.assertTrue(list(session.stream("Title it.", system_prompt="Synthetic."))[-1]["success"])
                self.assertEqual((fixture.requests[0]["text"]["format"]["type"], fixture.requests[0]["text"]["format"]["schema"]),
                                 ("json_schema", schema))

    def test_instructions_that_come_again_begin_each_prompt_as_the_one_the_provider_keeps(self):
        schema = {"type": "object", "properties": {"title": {"type": "string"}}, "required": ["title"], "additionalProperties": False}
        for binary in binaries():
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp, ResponsesFixture() as fixture:
                turns, home = [], Path(tmp) / "home"
                home.mkdir()
                (home / "config.toml").write_text(f'openai_base_url="{fixture.url}"\n[mcp_servers.theirs]\ncommand="unused"\n', encoding="utf-8")
                (home / "auth.json").write_text('{"OPENAI_API_KEY": "synthetic-fixture-key"}', encoding="utf-8")
                self.enterContext(patch.dict(os.environ, {"CODEX_HOME": str(home)}))
                def ask(words, instructions="Synthetic rule. " * 400, **options):
                    codex = Path(tmp).resolve() / paths.CHARACTER_AGENT / paths.RUNNER / "codex"
                    with closing(ManagedCodexSession(CodexConfig(
                            codex / "jobs" / f"job-{len(fixture.requests)}", "gpt-6.1-sol", cli_path=binary,
                            auth_mode="existing_login", output_schema=schema, shared_dir=str(codex), warms=True, **WORK), [])) as session:
                        session.on_own_turn = turns.append
                        self.assertTrue(list(session.stream(words, system_prompt=instructions, **options))[-1]["success"])
                    kept_by_now()
                ask("MATERIAL-ONE")
                first, kept = fixture.requests
                self.assertNotIn("MATERIAL", json.dumps(kept))
                [end] = [n for n, item in enumerate(kept["input"], 1) if codex_prefix.OPENING in json.dumps(item)]  # the provider keeps it to there
                self.assertEqual([(turn["text"], turn["usage"]["output_tokens"]) for turn in turns], [("", 3)])
                ask("MATERIAL-TWO", history=[[{"role": "user", "content": "Earlier words"}, {"role": "assistant", "content": "Earlier reply"}]])
                ask("MATERIAL-THREE")
                self.assertEqual(len(fixture.requests), 4)
                for request, words in zip(fixture.requests[2:], ("MATERIAL-TWO", "MATERIAL-THREE")):
                    self.assertEqual(request["input"][:end], kept["input"][:end])
                    self.assertEqual([request[key] for key in ("prompt_cache_key", "text", "reasoning", "model")],
                                     [kept[key] for key in ("prompt_cache_key", "text", "reasoning", "model")])
                    said = json.dumps(request["input"][end:])
                    self.assertEqual((said.count("MATERIAL"), words in said, "Earlier words" in said), (1, True, words == "MATERIAL-TWO"))
                self.assertEqual([path for path in Path(tmp).rglob("*") if path.is_file() and b"MATERIAL" in path.read_bytes()], [])
                ask("MATERIAL-SHORT", instructions="Synthetic.")
                self.assertEqual(len(fixture.requests), 5)  # too short for the provider to keep
                with patch.object(codex_runner.CodexRunner, "go_on", AsyncMock(return_value=None)) as refused:
                    for words in ("MATERIAL-FOUR", "MATERIAL-FIVE"):
                        ask(words, instructions="Another rule. " * 400)
                self.assertEqual((len(fixture.requests), refused.await_count), (7, 1))  # what fails is not tried with each session

    def test_interrupt_does_not_wait_for_domain_tool_callback(self):
        for binary in binaries():
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp, ResponsesFixture({
                    'type': 'function_call', 'name': 'fixture_read', 'arguments': '{}'}) as fixture:
                entered, release, cancel = threading.Event(), threading.Event(), threading.Event()
                events = []
                def handler(_name, _args, **_):
                    entered.set(); release.wait(10); return {'late': True}
                worker = threading.Thread(target=lambda: events.extend(
                    self.run_fixture(binary, fixture, Path(tmp), handler, cancelled=cancel))); worker.start()
                try:
                    self.assertTrue(entered.wait(HANG))
                    cancel.set(); worker.join(4)
                    self.assertFalse(worker.is_alive())
                    self.assertEqual(events[-1]['subtype'], 'cancelled')
                finally:
                    release.set(); cancel.set(); worker.join(5)

    @staticmethod
    async def lose_pipe(client):
        client.proc.stdin.close()

    def test_parent_pipe_loss_reaps_actual_app_server(self):
        for binary in binaries():
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                pid_file, wrapper = Path(tmp) / 'pid', Path(tmp) / 'wrapper.py'
                wrapper.write_text(WRAPPER, encoding='utf-8')
                cli = program(tmp, 'codex', wrapper, REAL_CODEX=binary, PID_FILE=str(pid_file))
                session = ManagedCodexSession(CodexConfig(Path(tmp) / 'state', 'default', cli_path=cli, **WORK))
                try:
                    session._ensure("You are a personal assistant.")
                    pid = int(pid_file.read_text(encoding='utf-8'))
                    on_loop(self.lose_pipe(session._link.client)).result()
                    until(self, lambda: not exists(pid), 2, 'Codex app-server survived lost parent pipe')
                finally:
                    session.close()
                    join_reapers()


class CodexLogDatabaseTests(unittest.IsolatedAsyncioTestCase):
    DATABASE = ("logs_2.sqlite", "logs_2.sqlite-wal", "logs_2.sqlite-shm")

    async def test_log_database_lives_only_as_long_as_the_session(self):
        with tempfile.TemporaryDirectory() as directory:
            subject = codex_runner.CodexRunner({
                "state_dir": directory, "model": "gpt-6.1-sol", "cli_path": sys.executable, "auth_mode": "api_key",
                "api_key": "", "base_url": "https://api.openai.com/v1"}, {})
            subject.emit = lambda event: None
            logs = Path(directory) / "logs"
            logs.mkdir()
            for name in self.DATABASE + ("keep.txt",):
                (logs / name).write_text("turn content", encoding="utf-8")
            seen = {}

            async def start():
                seen["at_launch"] = sorted(path.name for path in logs.iterdir())
                (logs / "logs_2.sqlite").write_text("tool result", encoding="utf-8")

            async def disconnect():
                seen["at_exit"] = (logs / "logs_2.sqlite").exists()

            client = SimpleNamespace(start=AsyncMock(side_effect=start), write=AsyncMock(),
                                     disconnect=AsyncMock(side_effect=disconnect), proc=SimpleNamespace(pid=4343),
                                     request=AsyncMock(side_effect=lambda method, params: {
                                         "initialize": {}, "config/read": {"config": {}},
                                         "thread/start": {"thread": {"id": "thread-1"}}}[method]))
            subject.queue.put_nowait({"type": "init", "tools": [], "system_prompt": ""})
            subject.queue.put_nowait(None)
            with patch.object(codex_runner, "AppServer", return_value=client), \
                    patch.object(subject, "_command", AsyncMock(side_effect=["codex-cli 0.166.0",
                        json.dumps({"models": [{"slug": "gpt-6.1-sol"}]}), "[]"])):
                await asyncio.wait_for(subject.live(), 5)
            self.assertEqual(seen["at_launch"], ["keep.txt"])
            self.assertTrue(seen["at_exit"])
            self.assertEqual(sorted(path.name for path in logs.iterdir()), ["keep.txt"])

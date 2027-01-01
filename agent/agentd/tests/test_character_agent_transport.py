"""Process-boundary regressions; fake runner, deliberately no model claims."""
import asyncio
from concurrent.futures import Future
import json
import os
from pathlib import Path
import select
import signal
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from support import HANG, PICTURE, assert_private, link_dir, until
from character_agent.harness.acp_runner import AcpAgent
from character_agent.harness.cli_transports import CodexConfig
from character_agent.harness.codex_client import AppServer
from character_agent.harness.pi_transport import PiProcess
from character_agent.harness.stdio import RunnerFailure
from character_agent.harness.transport import HarnessError, join_reapers, ManagedRunnerSession, record_frame, runner_environment
from infra.platform import make_private_dir

# Every bridged harness config names the directory its own tools work in.
WORK = {"workspace_dir": tempfile.gettempdir(), "native_tools": True}

FAKE_RUNNER = r'''
import json,sys,time
n=0
queries=0
pending=None
def ask(rid):
 send(dict(type='permission_request',run_id=rid,request_id='perm-'+str(queries),title='Edit notes',kind='edit',
  locations=['/work/notes.txt'],raw_input={'path':'/work/notes.txt'},
  options=[dict(option_id='allow-once',name='Allow once',kind='allow_once')]))
def send(event):
 global n
 n+=1
 print(json.dumps(dict(v=1,seq=n,**event)),flush=True)
for raw in sys.stdin:
 m=json.loads(raw)
 if m['type']=='init':
  if m['system_prompt']=='held-ready': time.sleep(5)
  if m['system_prompt']=='unstartable':
   send(dict(type='error',code='ProcessError',message='Character harness could not start',failure=dict(code='auth_expired')))
  send(dict(type='ready',session_id=None,tool_names=[x['name'] for x in m['tools']],prompt_images=m['system_prompt']!='text-only'))
 elif m['type']=='query':
  queries+=1
  rid=m['run_id']
  if m['prompt']=='steer':
   pending=rid
   send(dict(type='text_delta',run_id=rid,text='Working'))
  elif m['prompt']=='tool':
   pending=rid
   send(dict(type='tool_request',run_id=rid,tool_call_id='call-'+str(queries),name='fixture',args={'query':queries}))
  elif m['prompt']=='permission':
   pending=rid
   ask(rid)
  elif m['prompt']=='history':
   send(dict(type='text_delta',run_id=rid,text=json.dumps(m['history'])))
   send(dict(type='result',run_id=rid,success=True,subtype='success',session_id='session'))
  elif m['prompt']=='pictures':
   send(dict(type='text_delta',run_id=rid,text=json.dumps(m.get('images',[]))))
   send(dict(type='result',run_id=rid,success=True,subtype='success',session_id='session'))
  elif m['prompt']=='burst':
   for i in range(600): send(dict(type='text_delta',run_id=rid,text=str(i)))
   send(dict(type='result',run_id=rid,success=True,subtype='success',session_id='session'))
  elif m['prompt']=='surrogate':
   send(dict(type='text_delta',run_id=rid,text='\ud800'))
   send(dict(type='result',run_id=rid,success=False,subtype='model_error',session_id='session',
    error_message='quoted request text'))
 elif m['type']=='steer':
  if m['text']=='Taken':
   send(dict(type='steer_result',run_id=pending,steer_id=m['steer_id'],accepted=True,code=None))
  send(dict(type='result',run_id=pending,success=True,subtype='success'))
 elif m['type']=='tool_result':
  if pending==m['run_id']:
   send(dict(type='text_delta',run_id=pending,text=json.dumps(m['result'])))
   send(dict(type='result',run_id=pending,success=not m['is_error'],subtype='success',session_id='session'))
   pending=None
 elif m['type']=='permission_result':
  if pending==m['run_id']:
   send(dict(type='text_delta',run_id=pending,text=json.dumps(m)))
   send(dict(type='result',run_id=pending,success=True,subtype='success',session_id='session'))
   pending=None
 elif m['type']=='close':
  break
'''


class FakeSession(ManagedRunnerSession):
    """A session whose engine is FAKE_RUNNER, written to the file runner."""
    def __init__(self, runner, *args):
        super().__init__(*args)
        self.runner = runner

    def _open(self, env):
        return PiProcess([sys.executable, "-I", "-B", "-X", "utf8", str(self.runner)], env,
                         Path(self.config.state_dir).absolute() / "workspace")


class StdioTests(unittest.IsolatedAsyncioTestCase):
    async def test_a_prompt_fails_when_the_agent_exits_and_a_helper_holds_stdout(self):
        agent = """
import os, subprocess, sys
sys.stdin.readline()
subprocess.Popen([sys.executable, "-I", "-c", "import time; time.sleep(30)"])
os._exit(7)
"""
        client = AcpAgent([sys.executable, "-I", "-c", agent], {}, ".", None, None)
        await client.start()
        self.addAsyncCleanup(client.disconnect, 0, 0)
        prompt = asyncio.create_task(client.request("session/prompt", {}, timeout=None))
        self.assertTrue(await client.exited(3))
        self.assertEqual(client.proc.returncode, 7)
        with self.assertRaisesRegex(RunnerFailure, client.EXITED):
            await asyncio.wait_for(prompt, 1)

    async def test_the_request_timeout_includes_a_stalled_write_and_the_queue_behind_it(self):
        client = AppServer([], {}, ".", None)
        client.proc = SimpleNamespace(stdin=SimpleNamespace(write=Mock(), drain=asyncio.Event().wait))
        async with asyncio.timeout(1):
            errors = await asyncio.gather(client.request("turn/start", {"input": [PICTURE]}, timeout=.02),
                                          client.request("config/read", {}, timeout=.01), return_exceptions=True)
        for error in errors:
            self.assertIsInstance(error, RunnerFailure)
            self.assertEqual(str(error), "codex_request_timeout")
        self.assertEqual(client.pending, {})


class ManagedTransportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        make_private_dir(self.root)  # as agentd makes its state directory
        self.runner = self.root / "fake_runner.py"
        self.runner.write_text(FAKE_RUNNER, encoding="utf-8")
        self.sessions = []

    def tearDown(self):
        for session in self.sessions:
            session.close()
        join_reapers()  # a runner still open holds the directory it works in
        self.tmp.cleanup()

    def session(self, permission_handler=None, folder="state", **config):
        cfg = CodexConfig(str(self.root / folder), "fixture-model", "fixture-key", cli_path=str(self.root / "codex"), **config, **WORK)
        session = FakeSession(self.runner, cfg, [{"name": "fixture", "description": "Test only",
                                                  "input_schema": {"type": "object"}}], permission_handler)
        self.sessions.append(session)
        return session

    def test_steering_waits_for_the_answer_or_the_end_of_the_run(self):
        class Unhurried(Future):
            def result(self, timeout=None):
                if timeout is not None:  # a wait with a bound is over before the answer
                    raise TimeoutError
                return super().result()
        session = self.session()
        for words, expected in (("Taken", (True, None)), ("Dropped", (False, "steer_dropped"))):
            with self.subTest(words), patch("character_agent.harness.transport.Future", Unhurried):
                events = session.stream("steer", system_prompt="persona", run_id=words)
                self.assertEqual(next(events)["type"], "ready")
                self.assertEqual(next(events)["text"], "Working")
                outcome = session.steer(words, run_id=words)
                self.assertTrue(list(events)[-1]["success"])
                self.assertEqual(outcome, expected)

    def test_per_run_tool_handler_replaces_stale_scope_closure(self):
        session = self.session()
        first = list(session.stream("tool", system_prompt="persona", tool_handler=lambda n,a,**_: {"scope": "one"}))
        second = list(session.stream("tool", system_prompt="persona", tool_handler=lambda n,a,**_: {"scope": "two"}))
        self.assertEqual([e["result"] for e in first if e["type"] == "tool_finished"], [{"scope": "one"}])
        self.assertEqual([e["result"] for e in second if e["type"] == "tool_finished"], [{"scope": "two"}])
        self.assertTrue(second[-1]["success"])

    def test_a_tool_that_breaks_is_logged_with_its_error_and_a_refusal_without(self):
        def broken(error):
            def handler(*_, **__):
                raise error
            return handler
        session = self.session()
        for error, told in ((KeyError("row"), "KeyError"), (ValueError("bad_arguments"), None)):
            with self.subTest(error), self.assertLogs("character_agent.harness.transport", "WARNING") as logs:
                list(session.stream("tool", system_prompt="persona", tool_handler=broken(error)))
            fault = getattr(logs.records[0], "fault", None)
            self.assertEqual(fault and type(fault["error"]).__name__, told)

    def test_pictures_go_to_an_engine_that_takes_them_and_asking_first_starts_it_once(self):
        for prompt, takes in (("persona", True), ("text-only", False)):
            with self.subTest(prompt):
                session = self.session()
                self.assertEqual(session.takes_pictures(prompt), takes)
                proc = session._link.proc
                events = list(session.stream("pictures", system_prompt=prompt, images=[PICTURE]))
                self.assertEqual(json.loads(next(e["text"] for e in events if e["type"] == "text_delta")), [PICTURE] * takes)
                self.assertIs(session._link.proc, proc)

    def test_an_engine_left_alone_ends_and_the_next_turn_starts_it_with_the_history(self):
        timers = []
        class Timer:
            def __init__(self, seconds, end):
                self.seconds, self.end = seconds, end
            def start(self):
                if self.seconds == ManagedRunnerSession.IDLE_SECONDS:
                    timers.append(self)
            def cancel(self):
                pass
        history = [[{"role": "user", "content": "My cat is Momo."}]]
        with patch("character_agent.harness.transport.threading.Timer", Timer):
            session = self.session()
            def left_alone():
                proc = session._link.proc
                timers[-1].end()
                self.assertIsNotNone(proc.wait(HANG))
            def told():
                events = list(session.stream("history", system_prompt="persona", history=history))
                return json.loads(next(e["text"] for e in events if e["type"] == "text_delta"))
            session.prewarm()
            left_alone()
            self.assertEqual(told(), history)
            self.assertIsNone(told())
            early = timers[-1]
            session.prewarm()  # the user opened the chat again
            early.end()
            self.assertIsNone(told(), "it is still the same process")
            left_alone()
            self.assertEqual(told(), history)

    def test_an_engine_opened_ahead_begins_the_first_run_at_once_unless_its_tools_changed(self):
        history = [[{"role": "user", "content": "My cat is Momo."}]]
        for changed in (False, True):
            with self.subTest(changed=changed):
                session, sent = self.session(), []
                send = session._send
                def record(message, link):
                    sent.append((message["type"], link.proc.pid))
                    send(message, link)
                session._send = record
                session.prewarm("persona")
                self.assertEqual([kind for kind, _ in sent], ["init"])
                if changed:
                    session.tool_definitions = [{**session.tool_definitions[0], "description": "Another"}]
                events = list(session.stream("history", system_prompt="persona", history=history))
                self.assertEqual(json.loads(next(e["text"] for e in events if e["type"] == "text_delta")), history)
                self.assertEqual([kind for kind, _ in sent], ["init"] * (1 + changed) + ["query"])
                self.assertEqual(len({pid for _, pid in sent}), 1 + changed)

    def test_a_finished_jobs_folder_goes_and_nothing_else_does(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "keep.txt").write_text("the user's", encoding="utf-8")
        runner = self.root / "character-agent/runner"
        linked = self.root / "linked/character-agent/runner"
        linked.mkdir(parents=True)
        link_dir(linked / "codex", outside)
        folders = [runner / "codex/jobs/one", runner / "codex/jobs/two", runner / "codex", self.root / "work/jobs/three",
                   linked / "codex/jobs/four"]
        sessions = [self.session(folder=folder) for folder in folders]
        for folder, session in zip(folders, sessions):
            list(session.stream("history", system_prompt="persona"))
            link_dir(folder / "link", outside)
        for i in (0, 2, 3, 4):
            sessions[i].close()
        join_reapers()
        self.assertEqual([folder.exists() for folder in folders], [False, True, True, True, True])
        self.assertTrue(sessions[1].running)
        self.assertTrue((outside / "keep.txt").exists())

    def test_a_slow_reader_gets_every_event_and_its_engine_lives(self):
        session = self.session()
        events = session.stream("burst", system_prompt="persona")
        self.assertEqual(next(events)["type"], "ready")
        first = next(events)
        until(self, lambda: session._events.qsize() == 600, timeout=HANG)  # the other 599 and the result
        rest = list(events)
        self.assertEqual([e["text"] for e in (first, *rest[:-1])], [str(i) for i in range(600)])
        self.assertTrue(rest[-1]["success"] and session.running)

    @unittest.skipUnless(os.name == "posix", "POSIX process groups")
    def test_close_ends_a_tool_that_ignores_sigterm_after_the_runner_exits(self):
        runner = """
import os, signal, sys, time
if os.fork():
    sys.stdin.readline()
else:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    print("ready", flush=True)
    time.sleep(30)
"""
        link = PiProcess([sys.executable, "-I", "-c", runner], {}, self.root)
        with os.fdopen(os.dup(link.proc.stdout.fileno()), "rb") as pipe:
            try:
                self.assertEqual(pipe.readline(), b"ready\n")
                link.close()
                self.assertTrue(select.select([pipe], [], [], 1)[0], "the tool still holds stdout after close")
            finally:
                if not select.select([pipe], [], [], 0)[0]:
                    os.killpg(link.proc.pid, signal.SIGKILL)

    def test_a_reply_closed_early_leaves_no_reader(self):
        events = self.session().stream("burst", system_prompt="persona")
        for _ in range(3):
            next(events)
        events.close()
        join_reapers()
        until(self, lambda: not any(t.name == "character-runner-reader" for t in threading.enumerate()), timeout=HANG)

    PERMISSION = {"run_id": "run-p", "request_id": "perm-1", "title": "Edit notes", "kind": "edit",
                  "locations": ["/work/notes.txt"], "raw_input": {"path": "/work/notes.txt"},
                  "options": [{"option_id": "allow-once", "name": "Allow once", "kind": "allow_once"}]}

    def test_permission_without_handler_is_answered_null(self):
        events = list(self.session().stream("permission", system_prompt="persona", run_id="run-p"))
        self.assertIsNone(json.loads(next(e["text"] for e in events if e["type"] == "text_delta"))["option_id"])

    def test_an_engine_that_works_on_without_a_run_is_heard_and_kept(self):
        class Link:
            running, at_work = True, True
            def start(self, receive):
                self.receive, self.sent = receive, []
            def send(self, message):
                self.sent.append(message)
                if message["type"] == "init": self.receive({"type": "ready", "session_id": None})
                if message["type"] == "query": self.receive({"type": "result", "run_id": message["run_id"], "success": True})
            def stop_run(self, run_id):
                self.sent.append({"type": "interrupt", "run_id": run_id})
            def close(self):
                self.running = False
        asked, link, told = [], Link(), []
        session = self.session(lambda request: asked.append(request) or "allow-once")
        session._open = lambda env: link
        session.on_own_turn = told.append
        list(session.stream("hello", system_prompt="persona", run_id="run-p"))
        link.receive({"type": "own_turn", "run_id": "run-p", "text": "Done"})
        self.assertEqual([turn["text"] for turn in told], ["Done"])
        link.receive({"type": "permission_request", **self.PERMISSION, "beside": True})
        until(self, lambda: link.sent[-1]["type"] == "permission_result", timeout=HANG)
        self.assertEqual((link.sent[-1]["option_id"], asked[0]["asked"]()), ("allow-once", True))
        link.receive({"type": "permission_withdrawn", "run_id": "run-p", "request_id": "perm-1"})
        self.assertFalse(asked[0]["asked"]())
        session._retire_idle(session._idle_timer)
        self.assertTrue(session.running)
        self.assertTrue(session.at_work)
        session.stop_beside()
        self.assertEqual(link.sent[-1], {"type": "interrupt", "run_id": None})
        with patch.object(session, "LEFT_SECONDS", 0.01):
            session.close_after_work()
            time.sleep(0.05)
            self.assertTrue(session.running)
            link.at_work = False
            until(self, lambda: not session.running, timeout=HANG)

    def silent_run(self, **options):
        """(session, the thread that follows its run, the run's events) with an engine that says nothing, to a stop and at its end either."""
        class Link:
            running, at_work = True, False
            def start(self, receive):
                self.receive = receive
            def send(self, message):
                if message["type"] == "init": self.receive({"type": "ready", "session_id": None})
                if message["type"] == "query": self.asked.set()
            def stop_run(self, run_id):
                pass
            def close(self):
                self.running = False
        link, session, events = Link(), self.session(), []
        link.asked, session._open = threading.Event(), lambda env: link

        def follow():
            try:
                events.extend(session.stream("work", system_prompt="persona", run_id="silent", **options))
            except HarnessError as error:
                events.append(error.code)
        run = threading.Thread(target=follow, daemon=True)
        run.start()
        self.assertTrue(link.asked.wait(HANG))
        return session, run, events

    def test_a_silent_run_is_looked_at_a_few_times_a_second(self):
        looks = []
        session, run, _ = self.silent_run(cancelled=lambda: looks.append(1) and False)
        time.sleep(.2)
        before = len(looks)
        time.sleep(1)
        self.assertLessEqual(len(looks) - before, 3)
        session.close()
        run.join(HANG)

    def test_what_ends_a_silent_run_wakes_it(self):
        over = threading.Event()
        ends = {"a stop": (lambda session: session.interrupt(), "cancelled"),
                "its caller, which wants it no more": (lambda session: (over.set(), session.recheck()), "cancelled"),
                "the close of its session": (lambda session: session.close(), "runner_disconnected")}
        with patch("character_agent.harness.transport.RECHECK", HANG), patch("character_agent.harness.transport.STOP_WAIT", .05):
            for name, (end, how) in ends.items():
                with self.subTest(name):
                    session, run, events = self.silent_run(cancelled=over)
                    time.sleep(.05)
                    end(session)
                    run.join(5)
                    self.assertFalse(run.is_alive())
                    self.assertEqual(events[-1] if isinstance(events[-1], str) else events[-1]["subtype"], how)
                    over.clear()
            with self.subTest("its own time limit"):
                _, run, events = self.silent_run(timeout=.1)
                run.join(5)
                self.assertEqual(events[-1], "run_timeout")

    def test_an_engine_that_cannot_start_tells_why(self):
        with self.assertRaises(HarnessError) as raised:
            list(self.session().stream("hello", system_prompt="unstartable"))
        self.assertEqual((raised.exception.code, raised.exception.failure), ("ProcessError", {"code": "auth_expired"}))

    def test_a_cancel_during_startup_ends_the_wait_for_ready(self):
        cancel = threading.Event()
        session = self.session()
        send = session._send
        def record(message, link):
            send(message, link)
            if message["type"] == "init":  # the runner holds its ready back 5 s from here
                cancel.set()
        session._send = record
        events, start = [], time.monotonic()
        with self.assertRaisesRegex(HarnessError, "cancelled"):
            events.extend(session.stream("hello", system_prompt="held-ready", cancelled=cancel))
        self.assertEqual(events, [])
        self.assertLess(time.monotonic() - start, 4)

    def test_the_frame_log_keeps_keys_and_model_errors_out_and_survives_a_lone_surrogate(self):
        log = self.root / "frames.jsonl"
        with patch("character_agent.harness.transport.FRAME_LOG", str(log)):
            events = list(self.session().stream("surrogate", system_prompt="the key is sk-ant-REDACTED"))
        self.assertEqual([e["type"] for e in events], ["ready", "text_delta", "result"])
        text = log.read_text(encoding="utf-8")
        for secret in ("sk-ant-REDACTED", "quoted request text"):
            self.assertNotIn(secret, text)
        self.assertEqual([(r["dir"], r["frame"]["type"]) for r in map(json.loads, text.splitlines())],
                         [("out", "init"), ("in", "ready"), ("out", "query"), ("in", "text_delta"), ("in", "result")])
        assert_private(self, log)

    def test_the_frame_log_leaves_the_users_codex_config_out(self):
        log = self.root / "frames.jsonl"
        server = {"command": "notes", "args": ["--pat", "plain-1"], "env": {"MY_PAT": "plain-2"}, "http_headers": {"X-Auth": "plain-3"}}
        with patch("character_agent.harness.transport.FRAME_LOG", str(log)):
            record_frame("in", self, SimpleNamespace(pid=1), {"id": 2, "result": {"config": {"mcp_servers": {"notes": server}}}})
        text = log.read_text(encoding="utf-8")
        self.assertEqual(json.loads(text)["frame"]["id"], 2)
        self.assertNotIn("plain-", text)

    def test_a_frame_log_failure_does_not_interrupt_chat(self):
        log = self.root / "missing" / "frames.jsonl"
        session = self.session()
        with patch("character_agent.harness.transport.FRAME_LOG", str(log)):
            with self.assertLogs("character_agent.harness.transport", "ERROR"):
                self.assertTrue(list(session.stream("history", system_prompt="persona"))[-1]["success"])
            log.parent.mkdir()
            self.assertTrue(list(session.stream("history", system_prompt="persona"))[-1]["success"])
        self.assertIn("text_delta", log.read_text(encoding="utf-8"))

    def test_runner_inherits_the_user_environment_but_not_endfield_tokens(self):
        config = CodexConfig(self.root, "model", "fixture-API-KEY", cli_path="/fixture/codex", **WORK)
        self.assertNotIn("fixture-API-KEY", repr(config))
        user = {"ANTHROPIC_AUTH_TOKEN": "user-token", "OPENAI_API_KEY": "user-key", "AWS_PROFILE": "work",
                "CLAUDE_CODE_USE_BEDROCK": "1", "HTTPS_PROXY": "https://proxy.example", "PATH": "/opt/user/bin:/usr/bin"}
        with patch.dict(os.environ, {**user, "AGENTD_HOOK_TOKEN": "internal", "AAC_CODEX_API_KEY": "endfield-key",
                                     "AAC_TTS_TOKEN_FILE": "/endfield/tts.token", "CODEX_HOME": "/native-profile"}):
            env = runner_environment(self.root / "isolated")
        self.assertLessEqual(user.items(), env.items())
        for key in ("AGENTD_HOOK_TOKEN", "AAC_CODEX_API_KEY", "AAC_TTS_TOKEN_FILE", "CODEX_HOME"):
            self.assertNotIn(key, env)
        self.assertEqual((env["DISABLE_TELEMETRY"], env["DISABLE_ERROR_REPORTING"]), ("1", "1"))
        for key in ("TEMP", "TMP") if sys.platform == "win32" else ("TMPDIR",):
            self.assertEqual(Path(env[key]), (self.root / "isolated/tmp").resolve())
        if sys.platform != "win32":  # Windows has no file modes; make_private_dir restricts the ACL there
            for child in ("tmp", "workspace"):
                self.assertEqual((self.root / "isolated" / child).stat().st_mode & 0o777, 0o700)

    def test_the_users_own_login_keeps_their_language_telemetry_and_thread_settings(self):
        own = {"LANG": "ja_JP.UTF-8", "DISABLE_TELEMETRY": "0", "OMP_NUM_THREADS": "6"}
        with patch.dict(os.environ, {**own, "OPENBLAS_NUM_THREADS": "1", "AGENTD_ADDED_ENV": "OPENBLAS_NUM_THREADS"}):
            os.environ.pop("DISABLE_ERROR_REPORTING", None)
            env = runner_environment(self.root / "isolated", auth_mode="existing_login")
            self.assertLessEqual(own.items(), env.items())
            self.assertFalse({"DISABLE_ERROR_REPORTING", "OPENBLAS_NUM_THREADS"} & env.keys())
            del os.environ["LANG"]  # as an app started from the Dock
            self.assertEqual(runner_environment(self.root / "isolated", auth_mode="existing_login")["LANG"], "en_US.UTF-8")

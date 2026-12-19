"""Process-boundary regressions; fake runner, deliberately no model claims."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness import transport
from character_agent.harness.cli_transports import AcpConfig, CodexConfig, ManagedAcpSession
from character_agent.harness.pi_config import PiConfig
from character_agent.harness.pi_transport import ManagedPiSession
from character_agent.harness.transport import HarnessError, ManagedRunnerSession, join_reapers, runner_environment

# Every bridged harness config names the directory its own tools work in.
WORK = {"workspace_dir": tempfile.gettempdir(), "native_tools": True}

FAKE_RUNNER = r'''
import json,signal,sys,time
n=0
queries=0
pending=None
late=None
stubborn=False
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
  caps={} if m['system_prompt']=='no-capabilities' else dict(capabilities=dict(cancel='process_kill',
   tool_injection='in_process',builtin_tools='unverified',system_prompt='prompt_prefix',usage='none',
   event_scope='global',native_questions=False))
  bad=dict(bad_value=('cancel','maybe'),bad_bool=('native_questions',1)).get(m['system_prompt'])
  if bad: caps['capabilities'][bad[0]]=bad[1]
  if m['system_prompt']=='missing-key': del caps['capabilities']['usage']
  if m['system_prompt']=='stubborn': signal.signal(signal.SIGTERM,signal.SIG_IGN)
  if m['system_prompt']=='slow-ready': time.sleep(.5)
  if m['system_prompt']=='held-ready': time.sleep(5)
  stubborn=m['system_prompt']=='stubborn'
  send(dict(type='ready',session_id=None,tool_names=[x['name'] for x in m['tools']],**caps))
 elif m['type']=='query':
  queries+=1
  rid=m['run_id']
  if m['prompt']=='bad-frame':
   print('not json',flush=True)
  elif m['prompt']=='wait':
   pending=rid
  elif m['prompt']=='tool':
   pending=rid
   send(dict(type='tool_request',run_id=rid,tool_call_id='call-'+str(queries),name='fixture',args={'query':queries}))
  elif m['prompt']=='permission':
   pending=rid
   ask(rid)
  elif m['prompt']=='permission-after-cancel':
   pending=late=rid
  elif m['prompt']=='surrogate':
   send(dict(type='text_delta',run_id=rid,text='\ud800'))
   send(dict(type='result',run_id=rid,success=False,subtype='model_error',session_id='session',
    error_message='quoted request text'))
  elif m['prompt']=='old-event':
   send(dict(type='text_delta',run_id='previous',text='must not show'))
   send(dict(type='result',run_id=rid,success=True,subtype='success',session_id='session'))
  else:
   send(dict(type='text_delta',run_id=rid,text=json.dumps({'query':queries,'history':m.get('history')})))
   send(dict(type='result',run_id=rid,success=True,subtype='success',session_id='session'))
 elif m['type']=='tool_result':
  if pending==m['run_id']:
   send(dict(type='text_delta',run_id=pending,text=json.dumps(m['result'])))
   send(dict(type='result',run_id=pending,success=not m['is_error'],subtype='success',session_id='session'))
   pending=None
 elif m['type']=='permission_result':
  if late==m['run_id']:
   send(dict(type='result',run_id=late,success=False,subtype='cancelled',session_id='session',text=json.dumps(m)))
   late=None
  elif pending==m['run_id']:
   send(dict(type='text_delta',run_id=pending,text=json.dumps(m)))
   send(dict(type='result',run_id=pending,success=True,subtype='success',session_id='session'))
   pending=None
 elif m['type']=='interrupt':
  if late==m['run_id']:
   ask(late)
   continue
  # Like the real runners: an interrupt for a run it does not have stops nothing.
  if pending!=m['run_id']:
   continue
  send(dict(type='result',run_id=m['run_id'],success=False,subtype='cancelled',session_id='session'))
  pending=None
 elif m['type']=='close' and not stubborn:
  break
'''


class ManagedTransportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.runner = self.root / "fake_runner.py"
        self.runner.write_text(FAKE_RUNNER, encoding="utf-8")
        self.sessions = []

    def tearDown(self):
        for session in self.sessions:
            session.close()
        self.tmp.cleanup()

    def session(self, permission_handler=None, **config):
        cfg = CodexConfig(str(self.root / "state"), "fixture-model", "fixture-key", cli_path=str(self.root / "codex"), **config, **WORK)
        session = ManagedRunnerSession(cfg, [{"name": "fixture", "description": "Test only",
                                              "input_schema": {"type": "object"}}],
                                      lambda name, args: {"answer": args["query"]}, permission_handler,
                                      runner_path=self.runner)
        self.sessions.append(session)
        return session

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_same_process_reused_and_history_only_in_first_query(self):
        session = self.session()
        a = list(session.stream("hello", system_prompt="persona", history=[["user", "answer"]]))
        pid = session.pid
        b = list(session.stream("again", system_prompt="persona", history=[["duplicate"]]))
        self.assertEqual(session.pid, pid)
        self.assertEqual(json.loads(a[1]["text"]), {"query": 1, "history": [["user", "answer"]]})
        self.assertEqual(json.loads(b[1]["text"]), {"query": 2, "history": None})
        self.assertEqual(b[-1]["session_id"], "session")

    @unittest.skipIf(sys.platform == "win32", "the fixture uses POSIX paths")
    def test_idle_runner_retires_and_restores_history_on_next_turn(self):
        session = self.session()
        session.IDLE_SECONDS = .05
        stream = session.stream("first", system_prompt="persona")
        self.assertEqual(next(stream)["type"], "ready")
        child = session._proc
        self.assertIsNone(session._idle_timer)
        list(stream)
        child.wait(timeout=5)
        self.assertIsNone(session.pid)
        events = list(session.stream("again", system_prompt="persona", history=[["user", "answer"]]))
        self.assertEqual(json.loads(events[1]["text"]), {"query": 1, "history": [["user", "answer"]]})

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_persona_change_starts_new_session_and_close_ends_it(self):
        session = self.session()
        list(session.stream("hello", system_prompt="one"))
        pid = session.pid
        result = list(session.stream("hello", system_prompt="two"))
        self.assertNotEqual(pid, session.pid)
        self.assertEqual(json.loads(result[1]["text"])["query"], 1)
        session.close()
        self.assertIsNone(session.pid)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_per_run_tool_handler_replaces_stale_scope_closure(self):
        session = self.session()
        first = list(session.stream("tool", system_prompt="persona", tool_handler=lambda n,a: {"scope": "one"}))
        second = list(session.stream("tool", system_prompt="persona", tool_handler=lambda n,a: {"scope": "two"}))
        self.assertEqual([e["result"] for e in first if e["type"] == "tool_finished"], [{"scope": "one"}])
        self.assertEqual([e["result"] for e in second if e["type"] == "tool_finished"], [{"scope": "two"}])
        self.assertTrue(second[-1]["success"])

    def test_interrupt_reaches_runner_while_tool_is_blocked(self):
        session = self.session()
        entered, release, cancel = threading.Event(), threading.Event(), threading.Event()
        results = []
        def tool(_name, _args):
            entered.set()
            release.wait(5)
            return {"effect": "late"}
        def consume():
            results.extend(session.stream("tool", system_prompt="persona", cancelled=cancel, tool_handler=tool))
        worker = threading.Thread(target=consume)
        worker.start()
        self.assertTrue(entered.wait(2))
        start = time.monotonic()
        cancel.set()
        worker.join(2)
        release.set()
        self.assertFalse(worker.is_alive())
        self.assertLess(time.monotonic()-start, 2)
        self.assertEqual(results[-1]["subtype"], "cancelled")
        self.assertFalse(results[-1]["success"])

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_context_handler_gets_original_call_id_once_and_typeerror_is_not_retried(self):
        calls = []
        def handler(_name, _args):
            raise AssertionError("Context-aware handler must be selected before invoking")
        def contextual(name, args, context):
            calls.append((name, args, context))
            raise TypeError("Synthetic domain failure after an effect")
        handler.call_with_context = contextual
        events = list(self.session().stream("tool", system_prompt="persona", run_id="run-fixture", tool_handler=handler))
        self.assertEqual(calls, [("fixture", {"query": 1}, {"tool_call_id": "call-1", "run_id": "run-fixture"})])
        self.assertFalse(events[-1]["success"])

    PERMISSION = {"run_id": "run-p", "request_id": "perm-1", "title": "Edit notes", "kind": "edit",
                  "locations": ["/work/notes.txt"], "raw_input": {"path": "/work/notes.txt"},
                  "options": [{"option_id": "allow-once", "name": "Allow once", "kind": "allow_once"}]}

    def permission_reply(self, events):
        return json.loads(next(e["text"] for e in events if e["type"] == "text_delta"))

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_permission_handler_answer_is_returned_to_runner(self):
        seen = []
        session = self.session(permission_handler=lambda request: seen.append(request) or "allow-once")
        events = list(session.stream("permission", system_prompt="persona", run_id="run-p"))
        self.assertEqual(seen, [self.PERMISSION])
        self.assertIn({"type": "permission_requested", **self.PERMISSION}, events)
        self.assertEqual(self.permission_reply(events), {"v": 1, "type": "permission_result", "run_id": "run-p",
                                                         "request_id": "perm-1", "option_id": "allow-once"})
        self.assertTrue(events[-1]["success"])

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_a_handlers_deny_reason_is_returned_to_runner(self):
        session = self.session(permission_handler=lambda request: (None, "Not a dropped file."))
        events = list(session.stream("permission", system_prompt="persona", run_id="run-p"))
        self.assertEqual(self.permission_reply(events), {"v": 1, "type": "permission_result", "run_id": "run-p",
                                                         "request_id": "perm-1", "option_id": None,
                                                         "message": "Not a dropped file."})

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_permission_handler_runs_in_the_turn_of_its_stream(self):
        from traces.trace_store import TURN_TRACE
        seen = []
        session = self.session(permission_handler=lambda request: seen.append(TURN_TRACE.get()) or "allow-once")
        traced = TURN_TRACE.set("trace-turn")
        try:
            list(session.stream("permission", system_prompt="persona", run_id="run-p"))
        finally:
            TURN_TRACE.reset(traced)
        self.assertEqual(seen, ["trace-turn"])

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_permission_without_handler_is_answered_null(self):
        events = list(self.session().stream("permission", system_prompt="persona", run_id="run-p"))
        self.assertIn({"type": "permission_requested", **self.PERMISSION}, events)
        self.assertIsNone(self.permission_reply(events)["option_id"])

    def test_cancel_after_ready_sends_no_query(self):
        cancel = threading.Event()
        session = self.session()
        sent = []
        write = session._write
        session._write = lambda message, *args: sent.append(message["type"]) or write(message, *args)
        stream = session.stream("hello", system_prompt="persona", run_id="run-r", cancelled=cancel)
        self.assertEqual(next(stream)["type"], "ready")
        cancel.set()
        self.assertEqual([e["subtype"] for e in stream], ["cancelled"])
        self.assertNotIn("query", sent)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_permission_request_after_cancel_is_answered_null(self):
        calls, cancel = [], threading.Event()
        session = self.session()
        write = session._write
        def query_then_cancel(message, *args):  # the cancel lands after the runner has the query
            write(message, *args)
            if message["type"] == "query":
                cancel.set()
        session._write = query_then_cancel
        stream = session.stream("permission-after-cancel", system_prompt="persona", run_id="run-c",
                                cancelled=cancel, permission_handler=lambda r: calls.append(r) or "allow-once")
        self.assertEqual(next(stream)["type"], "ready")
        events = list(stream)
        self.assertEqual(calls, [])
        self.assertNotIn("permission_requested", [e["type"] for e in events])
        self.assertEqual((events[-1]["subtype"], json.loads(events[-1]["text"])["option_id"]), ("cancelled", None))

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_second_stream_cannot_write_active_session(self):
        session = self.session()
        cancel = threading.Event()
        it = session.stream("wait", system_prompt="persona", cancelled=cancel)
        self.assertEqual(next(it)["type"], "ready")
        with self.assertRaisesRegex(HarnessError, "run_busy"):
            list(session.stream("hello", system_prompt="persona"))
        it.close()

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_malformed_runner_fails_without_exposing_raw_content(self):
        session = self.session()
        with self.assertRaisesRegex(HarnessError, "Invalid harness response"):
            list(session.stream("bad-frame", system_prompt="persona"))
        self.assertIsNone(session.pid)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_ready_capabilities_are_kept_on_the_session(self):
        session = self.session()
        self.assertIsNone(session.capabilities)
        ready = session.probe("persona")
        self.assertEqual(session.capabilities, ready["capabilities"])
        self.assertEqual(session.capabilities["cancel"], "process_kill")

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_ready_without_capabilities_is_a_protocol_error(self):
        session = self.session()
        with self.assertRaises(HarnessError) as raised:
            session.probe("no-capabilities")
        self.assertEqual(raised.exception.code, "runner_protocol_error")
        self.assertIsNone(session.pid)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_ready_with_capabilities_outside_c8_is_a_protocol_error(self):
        for prompt in ("bad_value", "bad_bool", "missing-key"):
            with self.subTest(prompt):
                session = self.session()
                with self.assertRaises(HarnessError) as raised:
                    session.probe(prompt)
                self.assertEqual(raised.exception.code, "runner_protocol_error")
                self.assertIsNone(session.pid)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_stale_run_events_do_not_reach_current_user(self):
        events = list(self.session().stream("old-event", system_prompt="persona"))
        self.assertFalse(any(e["type"] == "text_delta" for e in events))
        self.assertTrue(events[-1]["success"])

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_caller_timeout_reaps_runner(self):
        session = self.session()
        with self.assertRaisesRegex(HarnessError, "run_timeout"):
            list(session.stream("wait", system_prompt="persona", timeout=0.15))
        self.assertIsNone(session.pid)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_silent_stream_watchdog_fails_with_retryable_timeout_and_reaps_runner(self):
        session = self.session()
        session.STREAM_IDLE_TIMEOUT = 0.15
        with self.assertRaises(HarnessError) as caught:
            list(session.stream("wait", system_prompt="persona"))
        self.assertEqual(caught.exception.code, "stream_idle_timeout")
        self.assertEqual(caught.exception.failure["code"], "timeout")
        self.assertTrue(caught.exception.failure["retryable"])
        self.assertIsNone(session.pid)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_silent_stream_watchdog_waits_while_tool_or_permission_is_blocked(self):
        session = self.session(permission_handler=lambda req: (time.sleep(0.25), "allow-once")[1])
        session.STREAM_IDLE_TIMEOUT = 0.12
        events = list(session.stream("tool", system_prompt="persona",
                                     tool_handler=lambda name, args: (time.sleep(0.25), {"ok": True})[1]))
        self.assertTrue(events[-1]["success"])
        events = list(session.stream("permission", system_prompt="persona", run_id="run-perm-watch"))
        self.assertTrue(events[-1]["success"])

    @unittest.skipIf(sys.platform == "win32", "the fake runner ignores SIGTERM")
    def test_close_returns_before_a_stubborn_runner_is_reaped(self):
        acp = AcpConfig(str(self.root / "acp"), "", "fixture-agent", [sys.executable], python=sys.executable, **WORK)
        for session in (self.session(), ManagedAcpSession(acp, runner_path=self.runner)):
            with self.subTest(type(session).__name__):
                self.sessions.append(session)
                session.CLOSE_WAIT = 0.05
                list(session.stream("hello", system_prompt="stubborn"))
                proc = session._proc
                start = time.monotonic()
                session.close()
                self.assertLess(time.monotonic() - start, 0.2)
                self.assertIsNone(proc.poll())
                self.assertEqual(proc.wait(timeout=15), -9)

    @unittest.skipIf(sys.platform == "win32", "the fake runner ignores SIGTERM")
    def test_job_actor_next_runner_waits_for_the_last_ones_cleanup(self):
        actor = self.root / "character-agent/runner/codex/jobs/job-1"
        first = self.session()
        first.config = CodexConfig(str(actor), "fixture-model", "fixture-key", cli_path="/fixture/codex", **WORK)
        list(first.stream("hello", system_prompt="stubborn"))
        old = first._proc
        first.close()
        second = self.session()
        second.config = first.config
        events = list(second.stream("hello", system_prompt="persona"))
        self.assertIsNotNone(old.returncode)
        self.assertTrue(events[-1]["success"])
        self.assertTrue((actor / ".session.lock").exists())

    @unittest.skipIf(sys.platform == "win32", "the fake runner ignores SIGTERM")
    def test_a_runner_that_outlasts_its_kill_still_releases_its_actor(self):
        session = self.session()
        session.config = CodexConfig(str(self.root / "character-agent/runner/codex/jobs/job-2"), "fixture-model",
                                     "fixture-key", cli_path="/fixture/codex", **WORK)
        list(session.stream("hello", system_prompt="stubborn"))
        proc, lease = session._proc, session._runner_actor
        self.assertIsNotNone(lease)
        released = []
        release = transport.release_runner_actor
        with patch.object(proc, "wait", side_effect=subprocess.TimeoutExpired("runner", 2)), \
                patch("character_agent.harness.transport.release_runner_actor",
                      side_effect=lambda actor: released.append(actor) or release(actor)):
            session.close()
            join_reapers()
        self.assertEqual(proc.wait(timeout=5), -9)
        # join_reapers() also waits for the reapers of earlier tests.
        self.assertIn(lease, released)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_a_reaper_is_running_before_another_thread_can_join_it(self):
        session = self.session()
        list(session.stream("hello", system_prompt="persona"))
        errors, joiners, start = [], [], threading.Thread.start

        def join():
            try:
                join_reapers()
            except RuntimeError as error:
                errors.append(error)

        def late_start(thread):
            if thread.name == "character-runner-reaper":
                joiners.append(threading.Thread(target=join))
                start(joiners[-1])
                joiners[-1].join(.2)
            start(thread)
        with patch.object(threading.Thread, "start", late_start):
            session.close()
        for joiner in joiners:
            joiner.join(10)
        self.assertEqual((len(joiners), errors), (1, []))

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_a_runner_its_process_tree_cannot_track_is_ended(self):
        config = PiConfig(str(self.root / "pi"), "anthropic", "fixture-model", api_key="fixture-key",
                          node=sys.executable, runtime_dir=str(self.root))
        pi = ManagedPiSession(config, runner_path=self.runner)
        self.sessions.append(pi)
        for session, code in ((self.session(), "sdk_unavailable"), (pi, "pi_runtime_unavailable")):
            with self.subTest(code=code):
                spawned = []

                def refuse(proc):
                    spawned.append(proc)
                    raise OSError("job assignment refused")
                with patch("character_agent.harness.transport.track_group", refuse), \
                        self.assertRaisesRegex(HarnessError, code):
                    session.probe("persona")
                self.assertIsNotNone(spawned[0].poll())
                self.assertTrue(spawned[0].stdin.closed and spawned[0].stdout.closed)
                self.assertIsNone(session._proc)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_an_interrupt_before_the_query_is_written_cancels_it_in_the_same_runner(self):
        def credential():
            # The interrupt reaches the runner before the query does.
            session.interrupt()
            time.sleep(.2)
            return "fixture-key"
        config = PiConfig(str(self.root / "pi"), "anthropic", "fixture-model", api_key="fixture-key",
                          node=sys.executable, runtime_dir=str(self.root))
        session = ManagedPiSession(config, runner_path=self.runner, credential=credential)
        self.sessions.append(session)
        stream = session.stream("wait", system_prompt="persona", run_id="run-i")
        self.assertEqual(next(stream)["type"], "ready")
        pid, start = session.pid, time.monotonic()
        self.assertEqual([e["subtype"] for e in stream], ["cancelled"])
        self.assertLess(time.monotonic() - start, 2)
        self.assertEqual(session.pid, pid)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_a_cancel_during_startup_ends_the_wait_for_ready(self):
        cancel = threading.Event()
        session = self.session()
        write = session._write
        def record(message, *args):
            write(message, *args)
            if message["type"] == "init":  # the runner holds its ready back 5 s from here
                cancel.set()
        session._write = record
        events, start = [], time.monotonic()
        with self.assertRaisesRegex(HarnessError, "cancelled"):
            events.extend(session.stream("hello", system_prompt="held-ready", cancelled=cancel))
        self.assertEqual(events, [])
        self.assertLess(time.monotonic() - start, 4)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_a_failed_init_write_leaves_no_runner_to_reuse(self):
        session = self.session()
        tools = session.tool_definitions
        session.tool_definitions = [*tools, {"name": "large", "description": "x" * 8192, "input_schema": {"type": "object"}}]
        with patch("character_agent.harness.transport.MAX_FRAME", 4096), \
                self.assertRaisesRegex(HarnessError, "frame_too_large"):
            session.probe("persona")
        session.tool_definitions = tools
        events = list(session.stream("hello", system_prompt="persona"))
        self.assertTrue(events[-1]["success"])

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_a_close_while_startup_waits_for_ready_leaves_no_ready_runner(self):
        session = self.session()
        written, errors = threading.Event(), []
        write = session._write
        def record(message, *args):
            write(message, *args)
            if message["type"] == "init":
                written.set()
        session._write = record
        def probe():
            try:
                session.probe("slow-ready")
            except HarnessError as error:
                errors.append(error.code)
        worker = threading.Thread(target=probe)
        worker.start()
        self.assertTrue(written.wait(5))
        session.close()
        worker.join(5)
        self.assertEqual(errors, ["runner_not_running"])
        self.assertIsNone(session._ready)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_closing_generator_discards_unconsumed_sdk_turn(self):
        session = self.session()
        stream = session.stream("hello", system_prompt="persona")
        next(stream)
        self.assertEqual(next(stream)["type"], "text_delta")
        stream.close()
        self.assertIsNone(session.pid)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_cancelled_input_does_not_start_runner(self):
        session = self.session()
        cancel = threading.Event(); cancel.set()
        result = list(session.stream("hello", system_prompt="persona", cancelled=cancel))
        self.assertIsNone(session.pid)
        self.assertEqual(result[-1]["subtype"], "cancelled")

    def test_blocked_query_write_does_not_hold_up_close_or_interrupt(self):
        for action in ("close", "interrupt"):
            with self.subTest(action=action):
                session = self.session()
                session.CLOSE_WAIT = 0.25
                stream = session.stream("wait", system_prompt="persona")
                self.assertEqual(next(stream)["type"], "ready")
                proc = session._proc
                writing = threading.Event()
                def blocked_write(raw):
                    writing.set()
                    proc.wait(timeout=5)
                    raise BrokenPipeError()
                with ThreadPoolExecutor(2) as pool, patch.object(proc.stdin, "write", side_effect=blocked_write):
                    query = pool.submit(list, stream)
                    try:
                        self.assertTrue(writing.wait(2))
                        control = pool.submit(getattr(session, action))
                        control.result(timeout=0.2)
                        proc.wait(timeout=2)
                    finally:
                        if proc.poll() is None:
                            proc.kill()
                    with self.assertRaisesRegex(HarnessError, "runner_disconnected"):
                        query.result(timeout=2)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_frame_log_records_both_directions_with_credentials_redacted(self):
        log = self.root / "frames.jsonl"
        with patch("character_agent.harness.transport.FRAME_LOG", str(log)):
            events = list(self.session().stream("hello", system_prompt="persona", history=[["user", "answer"]]))
        text = log.read_text(encoding="utf-8")
        records = [json.loads(line) for line in text.splitlines()]
        out = [r["frame"] for r in records if r["dir"] == "out"]
        self.assertEqual([f["type"] for f in out], ["init", "query"])
        self.assertEqual((out[0]["system_prompt"], out[0]["config"]["api_key"]), ("persona", "[redacted]"))
        self.assertEqual((out[1]["prompt"], out[1]["history"]), ("hello", [["user", "answer"]]))
        self.assertNotIn("fixture-key", text)
        received = [r["frame"] for r in records if r["dir"] == "in"]
        self.assertEqual([f["type"] for f in received], [e["type"] for e in events])
        self.assertEqual({(r["backend"], r["pid"]) for r in records}, {("Runner", self.sessions[0].pid)})

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_frame_log_keeps_agent_env_and_model_errors_out_and_survives_a_lone_surrogate(self):
        log = self.root / "frames.jsonl"
        acp = AcpConfig(str(self.root / "acp"), "", "deepseek-harness", [sys.executable],
                        agent_env={"DEEPSEEK_API_KEY": "sk-x", "SERVICE_TOKEN": "tok-x"}, python=sys.executable, **WORK)
        session = ManagedAcpSession(acp, runner_path=self.runner)
        self.sessions.append(session)
        with patch("character_agent.harness.transport.FRAME_LOG", str(log)):
            events = list(session.stream("surrogate", system_prompt="persona"))
        self.assertEqual([e["type"] for e in events], ["ready", "text_delta", "result"])
        text = log.read_text(encoding="utf-8")
        for secret in ("sk-x", "tok-x", "quoted request text"):
            self.assertNotIn(secret, text)
        init = json.loads(text.splitlines()[0])["frame"]
        self.assertEqual(init["config"]["agent_env"]["DEEPSEEK_API_KEY"], "[redacted]")
        self.assertNotEqual(init["config"]["agent_env"]["PATH"], "[redacted]")
        self.assertEqual(log.stat().st_mode & 0o777, 0o600)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_a_full_frame_log_rotates_to_one_older_file(self):
        log = self.root / "frames.jsonl"
        log.write_text("old\n", encoding="utf-8")
        Path(f"{log}.1").write_text("oldest\n", encoding="utf-8")
        with patch("character_agent.harness.transport.FRAME_LOG", str(log)), \
                patch("character_agent.harness.transport.FRAME_LOG_BYTES", 3):
            list(self.session().stream("hello", system_prompt="persona"))
        self.assertTrue(Path(f"{log}.1").exists())
        self.assertFalse(Path(f"{log}.2").exists())
        self.assertNotIn("oldest", Path(f"{log}.1").read_text(encoding="utf-8"))
        # Every frame is more than 3 bytes, so the current file holds the last one only.
        self.assertEqual([json.loads(line)["frame"]["type"] for line in log.read_text(encoding="utf-8").splitlines()], ["result"])

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_an_unwritable_frame_log_leaves_the_turn_alone(self):
        expected = [e["type"] for e in self.session().stream("hello", system_prompt="persona")]
        with patch("character_agent.harness.transport.FRAME_LOG", str(self.root / "missing/frames.jsonl")), \
                self.assertLogs("character_agent.harness.transport", "WARNING") as logs:
            events = [e["type"] for e in self.session().stream("hello", system_prompt="persona")]
        self.assertEqual(events, expected)
        self.assertEqual(len(logs.output), 1)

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
        for key in ("TEMP", "TMP") if sys.platform == "win32" else ("TMPDIR",):
            self.assertEqual(Path(env[key]), (self.root / "isolated/tmp").resolve())
        if sys.platform != "win32":  # Windows has no file modes; make_private_dir restricts the ACL there
            for child in ("tmp", "workspace"):
                self.assertEqual((self.root / "isolated" / child).stat().st_mode & 0o777, 0o700)

    def test_invalid_credentials_and_api_url_are_rejected_before_spawn(self):
        with self.assertRaisesRegex(ValueError, "credentials_missing"):
            CodexConfig(self.root, "model", cli_path="/fixture/codex", **WORK).validate()
        for url in ("http://example.com", "https://user:pass@api.openai.com", "https://api.openai.com?key=x"):
            with self.assertRaisesRegex(ValueError, "invalid_api_url"):
                CodexConfig(self.root, "model", "key", cli_path="/fixture/codex", base_url=url, **WORK).validate()

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_a_closed_runners_end_never_reaches_the_next_runners_events(self):
        class Racing(ManagedRunnerSession):
            # The old runner's reader is held after its generation check while the next runner starts.
            old_reader = respawn = None

            @property
            def _events(self):
                if self.respawn is not None and threading.current_thread() is self.old_reader:
                    respawn, self.respawn = self.respawn, None
                    respawn()
                return self.__dict__["_events"]

            @_events.setter
            def _events(self, value):
                self.__dict__["_events"] = value
        cfg = CodexConfig(str(self.root / "state"), "fixture-model", "fixture-key", cli_path=str(self.root / "codex"), **WORK)
        session = Racing(cfg, [], runner_path=self.runner)
        self.sessions.append(session)
        before = set(threading.enumerate())
        session.probe("persona")
        [session.old_reader] = [t for t in threading.enumerate() if t not in before and t.name == "character-runner-reader"]
        session.respawn = lambda: session._spawn("persona")
        session.close()
        session.old_reader.join(10)
        if session.respawn is not None:
            # The reader never looked at the session's queue.
            session.respawn()
        self.assertEqual(list(session._events.queue), [])

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_a_runner_that_exits_between_turns_is_reaped_at_once(self):
        session = self.session()
        list(session.stream("hello", system_prompt="persona"))
        proc = session._proc
        proc.kill()
        deadline = time.monotonic() + 5
        while session.pid is not None and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertIsNone(session.pid)
        join_reapers()
        self.assertTrue(proc.stdout.closed)


if __name__ == "__main__":
    unittest.main()

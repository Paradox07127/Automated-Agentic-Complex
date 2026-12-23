"""Process-boundary regressions; fake runner, deliberately no model claims."""
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness.cli_transports import AcpConfig, CodexConfig, ManagedAcpSession
from character_agent.harness.transport import HarnessError, ManagedRunnerSession, runner_environment
from infra.platform import make_private_dir
from support import assert_private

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
  caps=dict(capabilities=dict(cancel='process_kill',
   tool_injection='in_process',builtin_tools='unverified',system_prompt='prompt_prefix',usage='none',
   event_scope='global',native_questions=False))
  if m['system_prompt']=='held-ready': time.sleep(5)
  send(dict(type='ready',session_id=None,tool_names=[x['name'] for x in m['tools']],**caps))
 elif m['type']=='query':
  queries+=1
  rid=m['run_id']
  if m['prompt']=='wait':
   pending=rid
  elif m['prompt']=='tool':
   pending=rid
   send(dict(type='tool_request',run_id=rid,tool_call_id='call-'+str(queries),name='fixture',args={'query':queries}))
  elif m['prompt']=='permission':
   pending=rid
   ask(rid)
  elif m['prompt']=='surrogate':
   send(dict(type='text_delta',run_id=rid,text='\ud800'))
   send(dict(type='result',run_id=rid,success=False,subtype='model_error',session_id='session',
    error_message='quoted request text'))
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
 elif m['type']=='interrupt':
  # Like the real runners: an interrupt for a run it does not have stops nothing.
  if pending!=m['run_id']:
   continue
  send(dict(type='result',run_id=m['run_id'],success=False,subtype='cancelled',session_id='session'))
  pending=None
 elif m['type']=='close':
  break
'''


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
        self.tmp.cleanup()

    def session(self, permission_handler=None, **config):
        cfg = CodexConfig(str(self.root / "state"), "fixture-model", "fixture-key", cli_path=str(self.root / "codex"), **config, **WORK)
        session = ManagedRunnerSession(cfg, [{"name": "fixture", "description": "Test only",
                                              "input_schema": {"type": "object"}}],
                                      lambda name, args, **_: {"answer": args["query"]}, permission_handler,
                                      runner_path=self.runner)
        self.sessions.append(session)
        return session

    def test_per_run_tool_handler_replaces_stale_scope_closure(self):
        session = self.session()
        first = list(session.stream("tool", system_prompt="persona", tool_handler=lambda n,a,**_: {"scope": "one"}))
        second = list(session.stream("tool", system_prompt="persona", tool_handler=lambda n,a,**_: {"scope": "two"}))
        self.assertEqual([e["result"] for e in first if e["type"] == "tool_finished"], [{"scope": "one"}])
        self.assertEqual([e["result"] for e in second if e["type"] == "tool_finished"], [{"scope": "two"}])
        self.assertTrue(second[-1]["success"])

    def test_interrupt_reaches_runner_while_tool_is_blocked(self):
        session = self.session()
        entered, release, cancel = threading.Event(), threading.Event(), threading.Event()
        results = []
        def tool(_name, _args, **_):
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

    PERMISSION = {"run_id": "run-p", "request_id": "perm-1", "title": "Edit notes", "kind": "edit",
                  "locations": ["/work/notes.txt"], "raw_input": {"path": "/work/notes.txt"},
                  "options": [{"option_id": "allow-once", "name": "Allow once", "kind": "allow_once"}]}

    def permission_reply(self, events):
        return json.loads(next(e["text"] for e in events if e["type"] == "text_delta"))

    def test_permission_without_handler_is_answered_null(self):
        events = list(self.session().stream("permission", system_prompt="persona", run_id="run-p"))
        self.assertIn({"type": "permission_requested", **self.PERMISSION}, events)
        self.assertIsNone(self.permission_reply(events)["option_id"])

    def test_silent_stream_watchdog_fails_with_retryable_timeout_and_reaps_runner(self):
        session = self.session()
        session.STREAM_IDLE_TIMEOUT = 0.15
        with self.assertRaises(HarnessError) as caught:
            list(session.stream("wait", system_prompt="persona"))
        self.assertEqual(caught.exception.code, "stream_idle_timeout")
        self.assertEqual(caught.exception.failure["code"], "timeout")
        self.assertTrue(caught.exception.failure["retryable"])
        self.assertIsNone(session._proc)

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
        assert_private(self, log)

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

if __name__ == "__main__":
    unittest.main()

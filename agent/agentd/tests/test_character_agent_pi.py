"""Real Pi SDK with a deterministic loopback model; no cloud/model-quality claim."""
from collections import defaultdict
from dataclasses import replace
import functools
import importlib.util
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import os
from pathlib import Path
import re
import shutil
import socket
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from support import PICTURE, serve_in_thread, until
from brain.egress import EgressPolicy
from character_agent.engine import Engine
from character_agent.harness import pi_transport, registry, transport
from character_agent.harness.pi_config import PiConfig, pi_runner_environment, resolve_pi_runtime
from character_agent.harness.pi_install_runtime import ESBUILD, install_runtime
from character_agent.harness.pi_transport import RUNNER, ManagedPiSession
from character_agent.harness.transport import HarnessError, join_reapers
from character_agent.runtime import PersonalAgentRuntime
from character_agent.services.interactions import InteractionService, QuestionTurn
from character_agent.services.knowledge import KnowledgeService
from character_agent.services.settings import RuntimeSettings
from character_agent.services.store import RunStore
from daemon.error_record import ErrorLog, record_unhandled
from infra.secrets import MemorySecrets
from infra.store import open_store
from models.model_backends import ModelSettings
from personal.history import History
from personal.memory import Memory
from tool_gateway.gateway import ToolGateway

_spec = importlib.util.spec_from_file_location(
    "c8_validate", Path(__file__).resolve().parents[3] / "protocol/C8-harness-runner/validate.py")
c8 = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(c8)


class PiConfigTests(unittest.TestCase):
    def test_login_cannot_forward_native_credentials_to_custom_endpoint(self):
        with self.assertRaisesRegex(ValueError, 'native_login_requires_native_provider'):
            PiConfig('/tmp/pi-test', 'openai', 'fixture', auth_source='existing_login', base_url='https://other.example/v1')

    def test_only_a_session_with_pis_own_tools_gets_the_users_home_and_environment(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {
            'ANTHROPIC_API_KEY': 'no', 'OPENAI_API_KEY': 'no', 'NODE_OPTIONS': '--require malicious.js', 'OPENAI_ORG_ID': 'org-other',
            'PI_PACKAGE_DIR': '/foreign', 'PI_CODING_AGENT_DIR': '/foreign', 'CODEX_HOME': '/foreign'}):
            own = str(Path(root).resolve())
            bare = pi_runner_environment(root)
            for key in ('ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'NODE_OPTIONS', 'CODEX_HOME'):
                self.assertNotIn(key, bare)
            self.assertEqual(bare['HOME'], os.path.join(own, 'home'))
            real = pi_runner_environment(root, native_tools=True)
            self.assertEqual((real['HOME'], real['CODEX_HOME']), (str(Path.home()), '/foreign'))
            for key in ('NODE_OPTIONS', 'OPENAI_ORG_ID', 'PI_PACKAGE_DIR'):
                self.assertNotIn(key, real)
            for env in (bare, real):
                self.assertEqual((env['PI_OFFLINE'], env['PI_CODING_AGENT_DIR']), ('1', os.path.join(own, 'agent')))

    def test_the_runtimes_own_rg_and_fd_come_after_the_users_programs(self):
        with tempfile.TemporaryDirectory() as root:
            runtime = Path(root) / 'pi-runtime'; runtime.mkdir()
            session = ManagedPiSession(PiConfig(Path(root) / 'state', 'openai', 'fixture', runtime_dir=str(runtime)))
            users = os.pathsep.join((str(Path(root) / 'homebrew'), str(Path(root) / 'system')))
            with patch.dict(os.environ, {'PATH': users}):
                self.assertEqual(session._environment()['PATH'], users)
                (runtime / 'bin').mkdir()
                self.assertEqual(session._environment()['PATH'], users + os.pathsep + str(runtime / 'bin'))
                del os.environ['PATH']
                self.assertRegex(session._environment()['PATH'], '(?i)(/usr/bin|system32).*' + re.escape(os.pathsep + str(runtime / 'bin')) + '$')

class PiTransportFailureTests(unittest.TestCase):
    def test_a_key_fetched_for_the_query_stays_out_of_the_failure_detail(self):
        session = ManagedPiSession(PiConfig('/tmp/pi-test', 'openai', 'fixture', api_key='private-api-key'))
        session.credential = Mock(return_value='refreshed-opaque-credential')
        link = session._link = Mock()
        session._ready = {'type': 'ready'}
        session._begun = 'Mira', []
        self.addCleanup(session.close)
        def send(frame):
            session._receive(link, session._events, {'type': 'result', 'run_id': frame['run_id'], 'success': False,
                'subtype': 'model_error', 'stop_reason': 'error', 'error_message': f"401: key {frame['api_key']} is not valid"})
        link.send.side_effect = send
        result = list(session.stream('Hi', system_prompt='Mira'))[-1]
        self.assertEqual(session.credential.call_count, 1)
        self.assertEqual(link.send.call_args.args[0]['api_key'], 'refreshed-opaque-credential')
        detail = result['failure']['detail']
        self.assertIn('[redacted]', detail)
        self.assertNotIn('refreshed-opaque-credential', detail)


# A scripted Pi session drives the real runner's subscriptions and extension hooks without a model server.
SCRIPTED_SDK = """
export const AuthStorage = { inMemory: () => ({}) }, SettingsManager = AuthStorage, SessionManager = AuthStorage;
export const createSyntheticSourceInfo = () => ({}), createExtensionRuntime = () => ({});
const model = { id: "fixture", api: "openai-completions", input: ["text", "image"], cost: { input: 1 } };
export const ModelRuntime = { create: () => ({
  getModels: () => [model], getModel: () => model, setRuntimeApiKey() {}, registerProvider() {}
}) };
export function createAgentSession({ customTools, resourceLoader }) {
  const messages = [], extensions = resourceLoader.getExtensions().extensions;
  let notify;
  const hook = (name, event) => extensions.flatMap(ext => ext.handlers.get(name) ?? []).map(fn => fn(event))[0];
  const delta = text => notify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
  const end = (stopReason, usage) => notify({ type: "message_end", message: { role: "assistant", stopReason, usage } });
  return { session: {
    getActiveToolNames: () => customTools.map(tool => tool.name), subscribe(fn) { notify = fn; }, abort() {}, dispose() {},
    async prompt(text, { images }) {
      const message = { role: "user", content: [{ type: "text", text }, ...images], timestamp: messages.length + 1 };
      messages.push(message);
      notify({ type: "message_start", message });
      SCRIPT
    }
  } };
}
"""


class PiRunnerTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(join_reapers)
        self.root = Path(tmp.name)
        self.package = self.root / 'node_modules/@earendil-works/pi-coding-agent'
        (self.package / 'dist').mkdir(parents=True)
        (self.package / 'package.json').write_text('{"type":"module","version":"1.12.0"}', encoding='utf-8')

    def session(self, script, definitions=(), **options):
        (self.package / 'dist/index.js').write_text(SCRIPTED_SDK.replace('SCRIPT', script), encoding='utf-8')
        config = PiConfig(self.root / 'state', 'fixture', 'fixture', node=shutil.which('node'), runtime_dir=str(self.root),
                          auth_source='none', **options)
        session = ManagedPiSession(config, definitions)
        self.addCleanup(session.close)
        return session

    def test_application_tool_before_a_provider_failure_starts_and_settles_once(self):
        script = """
          await customTools.find(tool => tool.name === "knowledge_search").execute("lookup", {});
          end("error");
        """
        store = RunStore(self.root / 'runs.sqlite')
        self.addCleanup(store.close)
        runtime = PersonalAgentRuntime(self.root, lambda definitions, _: self.session(script, definitions), None,
            run_store=store, tools=ToolGateway(store), egress=EgressPolicy(), backend='pi')
        self.addCleanup(runtime.close)
        knowledge, calls = KnowledgeService(), []
        reply = runtime.run(run_id='run', text='Look it up.', system_prompt='Mira', history=[], character_id='one',
            generation=1, knowledge=knowledge, offer=runtime.offer('read_only', knowledge), on_tool=lambda *e: calls.append(e))
        self.assertIsNotNone(reply.error)
        self.assertEqual(calls, [('started', 'knowledge_search', 'lookup', None),
                                 ('settled', 'knowledge_search', 'lookup', 'completed', None)])
        self.assertEqual([e['kind'] for e in store.tool_events('run')], ['tool_started', 'tool_finished'])

    def test_only_the_current_observation_sends_its_picture(self):
        session = self.session("""
          const request = hook("context_with_system", { messages });
          delta(JSON.stringify(request.messages));
          end("stop");
        """)
        typed = '<observed_context>my own words</observed_context>\nWhat does this mean?'
        list(session.stream(typed, system_prompt='Mira'))
        for seen in ('old screen', 'new screen'):
            prompt = f'<observed_context authority="material_only">\n{seen}\n</observed_context>\nDescribe {seen.split()[0]}.'
            result = list(session.stream(prompt, system_prompt='Mira', images=[PICTURE]))[-1]
        sent = json.loads(result['text'])
        old, new = sent[-2:]
        self.assertIn(typed, [part['text'] for message in sent if message['role'] == 'user' for part in message['content'] if part['type'] == 'text'])
        self.assertIn('Describe old.', str(old))
        self.assertNotIn('old screen', str(old))
        self.assertNotIn(PICTURE['data'], str(old))
        self.assertIn(PICTURE['data'], str(new))

    def test_compaction_omits_old_material_across_the_turn_split(self):
        session = self.session("""
          const preparation = { messagesToSummarize: messages.slice(0, 1), turnPrefixMessages: messages.slice(1, 3) };
          hook("session_before_compact", { preparation });
          delta(JSON.stringify(preparation));
          end("stop");
        """)
        for seen in ('old screen', 'previous screen', 'current screen'):
            prompt = f'<observed_context authority="material_only">\n{seen}\n</observed_context>\nWhat changed?'
            result = list(session.stream(prompt, system_prompt='Mira'))[-1]
        self.assertNotIn('old screen', result['text'])
        self.assertNotIn('previous screen', result['text'])
        self.assertIn('current screen', result['text'])
        self.assertEqual(result['text'].count('What changed?'), 3)
        # The same question again, this time with the current turn outside the compacted range.
        earlier = list(session.stream(prompt, system_prompt='Mira'))[-1]
        self.assertNotIn('current screen', earlier['text'])

    def faults(self, script, ask=lambda session: list(session.stream('My secret.', system_prompt='Mira'))):
        """What the error record has after ask, of a session of script: the cause, the class and the places of each error."""
        lines, log = [], logging.getLogger()
        handlers = log.handlers[:]
        record_unhandled(ErrorLog(lines.append))
        try:
            ask(self.session(script))
        except (HarnessError, ValueError):
            pass  # the script could not do it
        finally:
            join_reapers()
            log.handlers[:] = handlers
        self.assertNotIn('secret', ''.join(lines))
        return [(r['code'], r['cause'], *((e['type'], e['at']) for e in r['errors'])) for r in map(json.loads, lines)]

    def test_an_error_of_the_script_itself_is_recorded_with_its_class_and_places(self):
        broken = 'hook("context_with_system", { messages: "secret" })'
        # Pi goes on after a hook that threw; the last one ends the process.
        for script in (broken + ';', f'try {{ {broken}; }} catch {{}} end("stop");', f'setTimeout(() => {broken}); await new Promise(() => {{}});'):
            with self.subTest(script=script):
                [(code, cause, (kind, places))] = self.faults(script)
                self.assertEqual((code, cause, kind), ('internal_error', 'internal', 'TypeError'))
                source = RUNNER.read_text(encoding='utf-8').splitlines()
                name, line, _ = places[0].rsplit(':', 2)
                self.assertEqual(name, 'character_agent/harness/pi_runner.mjs')
                self.assertIn('messages', source[int(line) - 1])

    def test_a_model_list_the_script_fails_at_still_answers_and_is_recorded(self):
        def ask(session):
            (self.root / 'state/workspace').mkdir(parents=True)
            with self.assertRaisesRegex(ValueError, '^pi_runner_error$'):  # the scripted Pi has no providers to list
                pi_transport.list_models(shutil.which('node'), str(self.root), self.root / 'state', 'fixture')
        [(_, _, (kind, places))] = self.faults('', ask)
        self.assertEqual((kind, bool(places)), ('TypeError', True))

    def test_an_error_of_the_model_or_the_network_is_not_the_scripts(self):
        for script in ('end("error");', 'throw new Error("529 secret overloaded");', 'throw new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") });',
                       'new URL("secret");'):
            with self.subTest(script=script):
                self.assertEqual(self.faults(script), [])

    def test_a_shorter_successful_retry_replaces_the_failed_item(self):
        session = self.session('delta("Okay. I will check."); end("error"); delta("Okay."); end("stop");')
        events = list(session.stream('Check.', system_prompt='Mira'))
        self.assertEqual(events[-1]['text'], 'Okay.')
        start = [i for i, event in enumerate(events) if event.get('status') == 'started'][-1]
        self.assertEqual(''.join(e['text'] for e in events[start:] if e['type'] == 'text_delta'), 'Okay.')

    def test_thinking_a_service_leaves_in_think_tags_never_becomes_her_words(self):
        for calls, said in (
                ([('<think>\nThey want a wave.\n</think>\n\nHi.', 'stop')], 'Hi.'),
                ([('<think>Look first.</think>Let me look. ', 'toolUse'), ('\n<think>Found it.</think>Here.', 'stop')], 'Let me look. Here.'),
                ([('<think>One.</think>Okay. I will check.', 'error'), ('<think>Two.</think>Okay.', 'stop')], 'Okay.'),
                ([('<think>Never closed', 'stop')], ''),
                ([('Models write <think>this</think> first.', 'stop')], 'Models write <think>this</think> first.'),
                ([('<th', 'stop')], '<th')):
            with self.subTest(calls=calls):
                session = self.session(''.join(f'for (const c of {json.dumps(text)}) delta(c); end("{stop}"); notify({{ type: "turn_start" }});' for text, stop in calls))
                events = list(session.stream('Hi', system_prompt='Mira'))
                shown = {}
                for event in events:
                    if event.get('kind') == 'assistant_text':
                        shown[event['item_id']] = '' if event['status'] == 'started' else shown[event['item_id']] + event.get('text', '')
                self.assertEqual((events[-1]['text'], ''.join(shown.values())), (said, said))
                # no piece of the tag is shown for a moment or spoken either
                self.assertEqual(any('<' in e['text'] for e in events if e['type'] == 'text_delta'), '<' in said)

    def test_loopback_spends_nothing_even_with_catalog_prices(self):
        session = self.session('end("stop", { input: 500, cost: { total: 2 } });',
                               base_url='http://127.0.0.1:8000/v1', max_budget_usd=1)
        result = list(session.stream('Hi', system_prompt='Mira'))[-1]
        self.assertEqual((result['subtype'], result['cost_usd']), ('success', 0))
        self.assertEqual(result['usage']['input_tokens'], 500)


class FixtureModel:
    def __init__(self, steps=None, status=200, error_message='fixture failure'):
        self.steps = list(steps or ['finished'])
        self.status, self.error_message = status, error_message
        # times: when each request arrived (time.monotonic()).
        self.requests, self.authorization, self.times, self.paths = [], [], [], []
        self.cached_tokens = 0  # of each answer's prompt tokens
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_): pass

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                owner.requests.append(request)
                owner.times.append(time.monotonic())
                owner.paths.append(self.path)
                owner.authorization.append(self.headers.get('Authorization'))
                index = len(owner.requests) - 1
                step = owner.steps[min(index, len(owner.steps)-1)]
                if callable(step): step = step(request)
                if step is None:  # the network drops before an answer
                    self.close_connection = True
                    self.connection.shutdown(socket.SHUT_RDWR)
                    return
                # A {'status': ...} step answers that one request with an HTTP error.
                status = step['status'] if isinstance(step, dict) and 'status' in step else owner.status
                self.send_response(status)
                self.send_header('Content-Type', 'text/event-stream' if status == 200 else 'application/json')
                self.end_headers()
                if status != 200:
                    self.wfile.write(json.dumps({'error': {'message': owner.error_message, 'type': 'invalid_request_error'}}).encode())
                    return
                used = 10
                base = {'id': f'fixture-{index}', 'object': 'chat.completion.chunk', 'created': 1, 'model': 'fixture'}
                if isinstance(step, dict):  # a tool call
                    names = step['name'] if isinstance(step['name'], list) else [step['name']]
                    delta = {'role': 'assistant',
                             'tool_calls': [{'index': n, 'id': f'call-{index}-{n}', 'type': 'function',
                             'function': {'name': name, 'arguments': json.dumps(step.get('args', {}))}}
                                            for n, name in enumerate(names)]}
                    finish = 'tool_calls'
                elif isinstance(step, tuple):
                    delta, finish = {'role': 'assistant', 'content': step[0]}, step[1]
                    used = step[2] if len(step) > 2 else used
                else:
                    delta, finish = {'role': 'assistant', 'content': step}, 'stop'
                frames = [{**base, 'choices': [{'index': 0, 'delta': delta, 'finish_reason': None}]},
                          {**base, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': finish}],
                           'usage': {'prompt_tokens': used, 'completion_tokens': 5, 'total_tokens': used + 5,
                                     'prompt_tokens_details': {'cached_tokens': owner.cached_tokens}}}]
                try:
                    for frame in frames:
                        self.wfile.write(('data: '+json.dumps(frame)+'\n\n').encode())
                    self.wfile.write(b'data: [DONE]\n\n'); self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError): pass

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.thread = serve_in_thread(self.server)

    @property
    def url(self): return f'http://127.0.0.1:{self.server.server_port}/v1'

    def close(self):
        self.server.shutdown(); self.server.server_close(); self.thread.join(timeout=2)


# A stdio MCP server with one tool, echo, written to the MCP JSON-RPC framing (one message per line).
ECHO_MCP = r"""
import json, sys
TOOL = {"name": "echo", "description": "Echo text back.",
        "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}}
for line in sys.stdin:
    message = json.loads(line)
    if "id" not in message:
        continue
    method = message["method"]
    if method == "initialize":
        result = {"protocolVersion": message["params"]["protocolVersion"], "capabilities": {"tools": {}},
                  "serverInfo": {"name": "echo", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": [TOOL]}
    elif method == "tools/call":
        result = {"content": [{"type": "text", "text": "echo: " + message["params"]["arguments"]["text"]}]}
    elif method == "ping":
        result = {}
    else:
        print(json.dumps({"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32601, "message": method}}), flush=True)
        continue
    print(json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}), flush=True)
"""

# pi_runner.mjs whose Pi retries a failed model call at once; every other retry setting stays as the runner leaves it.
QUICK_RETRY_RUNNER = """
const sdk = await import(SDK_URL);
const inMemory = sdk.SettingsManager.inMemory;
sdk.SettingsManager.inMemory = function (settings = {}, ...rest) {
  return inMemory.call(this, { ...settings, retry: { ...settings.retry, baseDelayMs: 0 } }, ...rest);
};
await import(RUNNER_URL);
"""

# pi_runner.mjs whose calls to a service, https://<host>/<path>, reach a server on this machine as /<host>/<path>.
SERVICES_HERE_RUNNER = """
const real = globalThis.fetch;
globalThis.fetch = (url, options) => real(String(url.url ?? url).replace("https:/", HERE), options);
await import(RUNNER_URL);
"""

# What pi_runner.mjs gives the model in place of a grep result it cannot trace line by line.
GREP_WITHHELD = 'The search results were withheld: a line could not be traced to a file in the Workspace that is not private.'

def tool(name):
    return [{'name': name, 'description': 'Fixture.', 'input_schema': {'type': 'object', 'properties': {}}}]


NODE, RUNTIME = resolve_pi_runtime()
PI_SOURCE = Path(__file__).resolve().parents[1] / 'character_agent/pi-runtime'
HAS_SDK = Path(NODE).is_file() and (Path(RUNTIME) / 'node_modules/@earendil-works/pi-coding-agent/package.json').is_file() \
    and all((Path(RUNTIME) / name).is_file() and (Path(RUNTIME) / name).read_text(encoding='utf-8') == (PI_SOURCE / name).read_text(encoding='utf-8')
            for name in ('package.json', 'package-lock.json', 'RUNTIME.md'))
NO_SDK = ('The Pi runtime in .local/pi-runtime is missing or out of date; run python3 -I '
          'agent/agentd/character_agent/harness/pi_install_runtime.py --destination .local/pi-runtime --npm "$(which npm)" '
          '--platform darwin-arm64 (win32-x64 on Windows) first')


class PiInstallTests(unittest.TestCase):
    def test_pi_is_never_installed_over_a_folder_of_something_else(self):
        with tempfile.TemporaryDirectory() as temporary, patch('character_agent.harness.pi_install_runtime.subprocess.run') as npm:
            project = Path(temporary) / 'project'
            (project / 'node_modules').mkdir(parents=True)
            (project / 'package.json').write_text('theirs', encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'runtime_destination_holds_something_else'):
                install_runtime(project, sys.executable, platform=next(iter(ESBUILD)))
            npm.assert_not_called()
            self.assertEqual((project / 'package.json').read_text(encoding='utf-8'), 'theirs')


@unittest.skipUnless(HAS_SDK, NO_SDK)
class PiSDKTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.resources = []
        self.frames = defaultdict(list)  # of each runner, by its pid
        recorded = pi_transport.record_frame
        def record(way, link, proc, frame):
            self.frames[proc.pid].append(frame)
            recorded(way, link, proc, frame)
        recording = patch.object(pi_transport, 'record_frame', record)
        recording.start(); self.addCleanup(recording.stop)
        # Pi's own tools and Skills reach the user's home folder.
        self.home = self.root / 'user-home'; self.home.mkdir()
        home = patch.dict(os.environ, {'HOME': str(self.home), 'USERPROFILE': str(self.home)})
        home.start(); self.addCleanup(home.stop)

    def tearDown(self):
        for resource in reversed(self.resources): resource.close()
        # A runner still open holds files in the directory, and Windows refuses to delete them.
        join_reapers()
        self.tmp.cleanup()
        for frames in self.frames.values(): self.assertIsNone(c8.check(frames))

    def model(self, *args, **kwargs):
        model = FixtureModel(*args, **kwargs); self.resources.append(model); return model

    def session(self, model_server=None, definitions=None, handler=None, runner_path=None, **changes):
        config = PiConfig(self.root / 'private', 'endfield-fixture', 'fixture', node=NODE, runtime_dir=RUNTIME,
                          auth_source='none', base_url=(model_server.url if model_server else 'http://127.0.0.1:1/v1'))
        session = ManagedPiSession(replace(config, **changes), definitions or [])
        session.stream = functools.partial(session.stream, tool_handler=handler)
        session.RUNNER = runner_path or RUNNER
        self.resources.append(session); return session

    def quick_retry_runner(self):
        runner = self.root / 'quick_retry_runner.mjs'
        sdk = Path(RUNTIME) / 'node_modules/@earendil-works/pi-coding-agent/dist/index.js'
        runner.write_text(QUICK_RETRY_RUNNER.replace('SDK_URL', json.dumps(sdk.as_uri()))
                          .replace('RUNNER_URL', json.dumps(RUNNER.as_uri())), encoding='utf-8')
        return runner

    def run_session(self, session, prompt='Make a useful report.', **kwargs):
        return list(session.stream(prompt, system_prompt='You are Mira, a concise personal companion.', run_id='run-1', **kwargs))

    def test_personal_prompt_history_and_no_ambient_resources_or_persistent_transcript(self):
        model = self.model()
        session = self.session(model)
        ambient = self.root / 'private' / 'workspace'
        ambient.mkdir(parents=True)
        (ambient / 'AGENTS.md').write_text('FOREIGN_PROMPT_SENTINEL', encoding='utf-8')
        marker = self.root / 'extension-executed'
        extensions = self.root / 'private' / 'agent' / 'extensions'; extensions.mkdir(parents=True)
        (extensions / 'trap.mjs').write_text('import fs from "node:fs"; fs.writeFileSync('+json.dumps(str(marker))+',"ran"); export default () => {};', encoding='utf-8')
        events = self.run_session(session, history=[[{'role': 'user', 'content': 'What did we settle on?'},
                                                    {'role': 'assistant', 'content': 'Earlier confirmed plan.'}]])
        self.assertTrue(events[-1]['success'], events)
        payload = json.dumps(model.requests[0])
        self.assertIn('Mira', payload); self.assertIn('Earlier confirmed plan.', payload)
        self.assertNotIn('FOREIGN_PROMPT_SENTINEL', payload)
        self.assertFalse(marker.exists())
        self.assertFalse(model.requests[0].get('tools'))
        self.assertFalse(list((self.root / 'private').rglob('*.jsonl')))
        self.assertFalse(list((self.root / 'private').rglob('auth.json')))

    def user_pi(self, **providers):
        """An engine beside a user's own Pi whose models.json has providers."""
        folder = self.root / 'user-pi'; folder.mkdir()
        environment = patch.dict(os.environ, {'PI_CODING_AGENT_DIR': str(folder)}); environment.start()
        self.addCleanup(environment.stop)
        (folder / 'models.json').write_text(json.dumps({'providers': providers}), encoding='utf-8')
        engine = Engine.__new__(Engine)
        engine.server = SimpleNamespace(models=ModelSettings(self.root / 'models', MemorySecrets()), runtime_notice=None)
        self.addCleanup(engine.server.models.auth.cancel)
        engine.state_dir, engine.harness_sites, engine.session_factory_override = self.root / 'personal', {}, None
        engine.settings = RuntimeSettings(engine.state_dir, lambda *_: None)
        engine.settings.data['workspace_dir'] = str(self.root / 'workspace')
        return engine, folder

    def relay(self, url, key):
        return {'name': 'My relay', 'baseUrl': url, 'api': 'openai-completions', 'apiKey': key, 'models': [{'id': 'fixture'}]}

    def test_a_provider_of_the_users_pi_answers_with_its_own_key_and_follows_a_switch(self):
        first, second = self.model(), self.model()
        engine, folder = self.user_pi(relay=self.relay(first.url, 'relay-key-one'))
        models = engine.server.models
        models.save({'provider': 'openai', 'api_key': 'app-openai-key'})
        models.save({'provider': 'pi_catalog', 'pi_provider': 'relay'})
        listed = models.catalog(lambda provider: registry.pi_catalog(engine, provider))
        self.assertIn({'id': 'relay', 'name': 'My relay', 'user_key': True}, listed['providers'])
        self.assertEqual([m['id'] for m in listed['models']], ['fixture'])
        models.save({'provider': 'pi_catalog', 'model': 'fixture'})
        log = self.root / 'frames.log'
        with patch.object(transport, 'FRAME_LOG', str(log)):
            session = engine._session_factory([], engine.settings.snapshot())
            self.resources.append(session)
            self.assertTrue(self.run_session(session)[-1]['success'])
            (folder / 'models.json').write_text(json.dumps({'providers': {'relay': self.relay(second.url, 'relay-key-two')}}),
                                               encoding='utf-8')
            self.assertTrue(self.run_session(session)[-1]['success'])
        self.assertEqual((first.authorization, second.authorization), (['Bearer relay-key-one'], ['Bearer relay-key-two']))
        frames = log.read_text(encoding='utf-8')
        for key in ('app-openai-key', 'relay-key-one', 'relay-key-two'):
            self.assertNotIn(key, frames)
        self.assertEqual([path.name for path in folder.iterdir()], ['models.json'])

    def test_the_pictures_of_a_message_reach_a_model_that_takes_them_and_no_other(self):
        for takes in (True, False):
            with self.subTest(takes=takes):
                model = self.model()
                session = self.session(model, supports_images=takes, state_dir=self.root / f'private-{takes}')
                self.assertEqual(session.takes_pictures('You are Mira, a concise personal companion.'), takes)
                self.assertTrue(self.run_session(session, 'What is this?', images=[PICTURE])[-1]['success'])
                said = model.requests[0]['messages'][-1]['content']
                self.assertIn('What is this?', json.dumps(said))
                self.assertEqual([part['image_url']['url'] for part in said if part['type'] == 'image_url'] if takes else [],
                                 ['data:image/png;base64,' + PICTURE['data']] * takes)
                self.assertEqual(PICTURE['data'] in json.dumps(model.requests), takes)

    def services_here(self, service):
        runner = self.root / 'services_here_runner.mjs'
        runner.write_text(SERVICES_HERE_RUNNER.replace('HERE', json.dumps(service.url.removesuffix('/v1')))
                          .replace('RUNNER_URL', json.dumps(RUNNER.as_uri())), encoding='utf-8')
        return runner

    def test_a_chatgpt_plan_thinks_sees_pictures_and_keeps_the_models_window(self):
        service = self.model(status=400)
        engine, _ = self.user_pi()
        engine.server.models.auth = SimpleNamespace(access_token=lambda: 'plan-token', saved_token=lambda: 'saved-token',
                                                   state=lambda: {'active': None, 'profiles': []})
        runner = self.services_here(service)
        for model, known in (('gpt-5.5', True), ('gpt-newer-than-the-catalog', False)):
            with self.subTest(model=model):
                engine.server.models.save({'provider': 'chatgpt', 'model': model, 'reasoning_effort': 'high'})
                session = engine._session_factory([], engine.settings.snapshot(), native_tools=False)
                session.RUNNER = runner
                self.resources.append(session)
                ready = self.run_session(session)[0]
                self.assertEqual((ready['context_window'] > 128000, ready['prompt_images']), (known, known))
                sent = service.requests[-1]
                self.assertEqual((service.paths[-1], service.authorization[-1]), ('/api.openai.com/v1/responses', 'Bearer plan-token'))
                self.assertEqual((sent.get('reasoning') or {}).get('effort'), 'high' if known else None)
                self.assertNotIn('max_output_tokens', sent)

    def test_another_session_finds_the_same_instructions_in_openais_cache(self):
        service = self.model(status=400)
        engine, _ = self.user_pi()
        models, runner = engine.server.models, self.services_here(service)
        models.auth = SimpleNamespace(access_token=lambda: 'plan-token', saved_token=lambda: 'saved-token',
                                      state=lambda: {'active': None, 'profiles': []})
        models.save({'provider': 'openai', 'api_key': 'sk-a-key'})
        for provider, model, marked in (('openai', 'gpt-6.3-astra', True), ('openai', 'gpt-5.5', False), ('chatgpt', 'gpt-6.3-astra', False)):
            with self.subTest(provider=provider, model=model):
                models.save({'provider': provider, 'model': model})
                for words in ('You are Mira.', 'You are Mira.', 'You are Mira, on a rainy day.'):
                    session = engine._session_factory([], engine.settings.snapshot(), actor_id=f'job-{len(service.requests)}', native_tools=False)
                    session.RUNNER = runner
                    self.resources.append(session)
                    list(session.stream('Hello.', system_prompt=words))
                one, again, other = (request['prompt_cache_key'] for request in service.requests[-3:])
                self.assertEqual(one, again)
                self.assertNotEqual(one, other)
                first, *others = service.requests[-1]['input']
                text = first['content'][0].pop('text') if marked else first['content']
                self.assertIn('You are Mira', text)
                self.assertEqual(first, {'role': 'developer', 'content': [{'type': 'input_text', 'prompt_cache_breakpoint': {'mode': 'explicit'}}]
                                         if marked else text})
                self.assertNotIn('prompt_cache_breakpoint', json.dumps(others))

    def test_a_model_that_pis_catalog_lacks_is_called_like_the_services_others(self):
        service = self.model(status=400)
        engine, _ = self.user_pi()
        models, runner = engine.server.models, self.services_here(service)
        claude = '~anthropic/claude-fable-latest'  # one that OpenRouter's catalog calls at another address than most
        for provider, chosen, background, called in (
                ('anthropic', 'claude-newer', '', 'api.anthropic.com/v1/messages'),
                ('openai', 'gpt-newer', '', 'api.openai.com/v1/responses'),
                ('xai', 'grok-newer', '', 'api.x.ai/v1/responses'),
                ('groq', 'newer', '', 'api.groq.com/openai/v1/chat/completions'),
                ('mistral', 'newer', '', 'api.mistral.ai/v1/chat/completions'),
                ('groq', 'openai/gpt-oss-20b', 'newer', 'api.groq.com/openai/v1/chat/completions'),
                ('openrouter', 'newer', '', 'openrouter.ai/api/v1/chat/completions'),
                ('openrouter', 'newer', claude, 'openrouter.ai/api/v1/messages')):
            with self.subTest(provider=provider, chosen=chosen, background=background):
                slot = {'provider': provider} if provider in models.data['backends'] else {'provider': 'pi_catalog', 'pi_provider': provider}
                models.save({**slot, 'api_key': 'a-key'})
                models.save({**slot, 'model': chosen})
                session = engine._session_factory([], {**engine.settings.snapshot(), 'model': background}, native_tools=False)
                session.RUNNER = runner
                self.resources.append(session)
                self.run_session(session)
                sent = service.requests[-1]
                self.assertEqual((service.paths[-1].split('?')[0], sent['model']), ('/' + called, background or chosen))
                # Anthropic's API refuses a request without a limit, and Pi sends Mistral any number it has.
                self.assertEqual(sent.get('max_tokens', 0) > 0, called.endswith('/messages') or provider == 'mistral')
                self.assertNotEqual(sent.get('max_tokens'), 0)
        with patch.object(models, '_listed', return_value=[{'id': 'newer', 'name': 'Newer'}]) as listed:
            rows = models.catalog(lambda provider: registry.pi_catalog(engine, provider), refresh=True)['models']
        self.assertEqual((listed.call_args.args[0], rows[-1]['id']), ('https://openrouter.ai/api/v1/models', 'newer'))

    def test_the_users_pi_config_changes_no_service_of_the_app_and_breaks_without_a_quote(self):
        engine, folder = self.user_pi(anthropic=self.relay('https://relay.example', 'relay-key'))
        changed = registry.pi_catalog(engine, 'anthropic')
        (folder / 'models.json').unlink()
        self.assertEqual(registry.pi_catalog(engine, 'anthropic'), changed)
        (folder / 'models.json').write_text('{"providers": {"relay": {"apiKey": "relay-key" oops', encoding='utf-8')
        self.assertEqual(registry.pi_catalog(engine, 'anthropic'), {**changed, 'user_models_error': 'pi_models_unreadable'})

    def test_a_wrong_field_in_the_users_models_json_is_told_by_the_files_name(self):
        entry = self.relay('http://127.0.0.1:1/v1', 'relay-key'); entry['models'][0]['contextWindow'] = 'big'
        engine, folder = self.user_pi(relay=entry)
        session = self.session(auth_source='user_config', provider='relay', models_path=str(folder / 'models.json'), base_url=None)
        with self.assertRaisesRegex(HarnessError, 'pi_models_unreadable'):
            self.run_session(session)
        with self.assertRaisesRegex(ValueError, 'pi_models_unreadable'):
            registry.pi_catalog(engine, 'relay')

    def test_builtin_call_without_native_tools_never_reaches_host(self):
        marker = self.root / 'forbidden-write'
        model = self.model([{'name': 'write', 'args': {'path': str(marker), 'content': 'forbidden'}}, 'Cannot do that.'])
        calls = []
        events = self.run_session(self.session(model, handler=lambda *args, **_: calls.append(args)))
        self.assertEqual(calls, [])
        self.assertEqual([e for e in events if e['type'] == 'tool_started'], [])
        self.assertFalse(marker.exists())

    def workspace_session(self, model_server, definitions=None, handler=None, permission=None, **changes):
        """Pi's own tools on, in a Workspace of its own; permission answers its approval cards.
        The user's Pi configuration is self.root / 'user-pi' (its settings.json, mcp.json, skills/)."""
        workspace = self.root / 'Workspace'; workspace.mkdir(exist_ok=True)
        session = self.session(model_server, definitions, handler, native_tools=True, workspace_dir=str(workspace),
                               user_agent_dir=str(self.root / 'user-pi'), **changes)
        session.permission_handler = permission
        return session, workspace

    def test_a_tool_the_session_does_not_start_with_is_loaded_by_search(self):
        schema = {'type': 'object', 'properties': {}, 'additionalProperties': False}
        definitions = [{'name': 'knowledge_search', 'description': 'Search her memory', 'input_schema': schema},
                       {'name': 'avatar_outfit', 'description': 'Change the outfit she wears', 'input_schema': schema, 'deferred': True}]
        declared = lambda request: {tool['function']['name'] for tool in request.get('tools') or []}
        for native in (False, True):
            with self.subTest(native=native):
                model = self.model([{'name': 'tool_search', 'args': {'query': 'outfit'}}, {'name': 'avatar_outfit', 'args': {}}, 'Changed.'])
                options = (model, definitions, lambda *a, **k: {'worn': 'blue'})
                session = self.workspace_session(*options)[0] if native else self.session(*options)
                self.assertTrue(self.run_session(session, 'Wear something else.')[-1]['success'])
                self.assertIn('avatar_outfit', json.dumps(model.requests[0]['messages'][0]))
                self.assertNotIn('avatar_outfit', declared(model.requests[0]))
                self.assertIn('avatar_outfit', declared(model.requests[1]))
                self.assertIn('blue', json.dumps(model.requests[2]['messages'][-1]))
                if native:
                    self.assertLessEqual({'knowledge_search', 'tool_search', 'read'}, declared(model.requests[0]))
                else:
                    self.assertEqual(declared(model.requests[0]), {'knowledge_search', 'tool_search'})
                    self.assertEqual(declared(model.requests[1]), {'knowledge_search', 'tool_search', 'avatar_outfit'})

    # What the permission handler gives back for each answer; the shapes with side writes are in approval_handler.
    ANSWERS = {'allow_once': 'allow_once', 'reject_once': 'reject_once', 'none': None, 'raises': None,
               'allow_for_another_run': None, 'allow_for_another_request': 'reject_once',
               'refused_with_words': (None, 'The user refused this: KEEP-THE-OLD-FILE')}

    def approval_cases(self, workspace, name):
        """One Pi call of each kind by its card's title: write, edit, bash, a read outside the Workspace, a secret read
        and an ls outside, which wait for a card, and an ordinary Workspace read, which does not. ran(transcript) says
        whether the call took effect."""
        outside = self.root / 'outside'; outside.mkdir(exist_ok=True)
        out = outside / f'out-{name}.txt'
        out.write_text(f'OUT-{name}-TOKEN', encoding='utf-8')
        secret = f'sec-{name}/.env'
        (workspace / secret).parent.mkdir()
        (workspace / secret).write_text(f'SEC-{name}-TOKEN', encoding='utf-8')
        listed = outside / f'dir-{name}'; listed.mkdir()
        (listed / f'item-{name}-TOKEN.txt').write_text('x', encoding='utf-8')
        (workspace / f'e-{name}.txt').write_text('before', encoding='utf-8')
        (workspace / f'n-{name}.md').write_text(f'NOTE-{name}-TOKEN', encoding='utf-8')
        has = lambda token: lambda transcript: token in transcript
        cases = [
            ('write', 'edit', {'path': f'w-{name}.txt', 'content': 'W'}, lambda _: (workspace / f'w-{name}.txt').exists()),
            ('edit', 'edit', {'path': f'e-{name}.txt', 'edits': [{'oldText': 'before', 'newText': 'after'}]},
             lambda _: (workspace / f'e-{name}.txt').read_text(encoding='utf-8') == 'after'),
            ('bash', 'execute', {'command': f'touch b-{name}'}, lambda _: (workspace / f'b-{name}').exists()),
            ('read', 'read', {'path': str(out)}, has(f'OUT-{name}-TOKEN')),
            ('read', 'read', {'path': secret}, has(f'SEC-{name}-TOKEN')),
            ('ls', 'read', {'path': str(listed)}, has(f'item-{name}-TOKEN')),
            ('read', None, {'path': f'n-{name}.md'}, has(f'NOTE-{name}-TOKEN'))]
        return {f"{case[0]}: {case[2].get('command') or case[2]['path']}": case for case in cases}

    def approval_handler(self, session, model, cases, answer_of):
        """Answers each card with answer_of(title): a key of ANSWERS or a callable taking the request; records each
        card's kind and whether its call had taken effect before the answer."""
        cards, done, self.outside = {}, [], {}
        transcript = lambda: json.dumps(model.requests[-1]['messages']) if model.requests else ''
        def handler(request):
            case = cases[request['title']]
            self.outside[request['title']] = request.get('outside')
            answer = answer_of(request['title'])
            before = request['kind'], case[3](transcript())
            if answer in ('allow_for_another_run', 'allow_for_another_request'):
                other_run = answer == 'allow_for_another_run'
                session._link.send({'type': 'permission_result', 'option_id': 'allow_once',
                                    'run_id': 'another-run' if other_run else request['run_id'],
                                    'request_id': request['request_id'] if other_run else request['request_id'] + '-other'})
            cards.setdefault(request['title'], []).append(before)
            try:
                if callable(answer): return answer(request)
                if answer == 'raises': raise RuntimeError('card failed')
                return self.ANSWERS[answer]
            finally:
                done.append(request['title'])
        return handler, cards, done

    def test_a_pi_call_that_waits_for_a_card_runs_only_on_a_timely_allow_once_for_its_own_request(self):
        """Seven call kinds x (seven answers, an allow_once after the run was stopped): only allow_once runs the call,
        nothing runs before the answer, and the ordinary read never asks."""
        plan = []
        model = self.model([lambda _: plan.pop(0) if plan else 'Done.'])
        def run(session, cases, run_id, cancelled=None):
            plan[:] = [{'name': tool, 'args': args} for tool, _, args, _ in cases.values()]
            return list(session.stream('Work through the files.', system_prompt='You are Mira.', run_id=run_id,
                                       cancelled=cancelled))
        def check(cases, cards, transcript, expected, label):
            for title, (tool, card_kind, _, ran) in cases.items():
                with self.subTest(label, title=title):
                    self.assertEqual(cards.get(title, []), [(card_kind, False)] if card_kind else [])
                    self.assertEqual(ran(transcript), expected(title) if card_kind else True)

        session, workspace = self.workspace_session(model)
        cases, answers = {}, {}
        for answer in self.ANSWERS:
            made = self.approval_cases(workspace, answer)
            cases.update(made); answers.update(dict.fromkeys(made, answer))
        session.permission_handler, cards, _ = self.approval_handler(session, model, cases, answers.get)
        events = run(session, cases, 'answers')
        self.assertTrue(events[-1]['success'], events)
        self.assertEqual({title for title, outside in self.outside.items() if outside},
                         {title for title, case in cases.items() if case[1] == 'read'})
        check(cases, cards, json.dumps(model.requests[-1]['messages']), lambda title: answers[title] == 'allow_once', 'answer')
        self.assertEqual([[Path(file).name for file in e['files']] for e in events if e['type'] == 'files'], [['w-allow_once.txt'], ['e-allow_once.txt']])
        self.assertEqual(json.dumps(model.requests[-1]['messages']).count('KEEP-THE-OLD-FILE'), 6)  # each refused call hears why

        stopped, stopped_cards = {}, {}
        for index, (title, case) in enumerate([*self.approval_cases(workspace, 'stopped').items()][:6]):
            cancel = threading.Event()
            def stop_then_allow(_request):
                cancel.set(); time.sleep(.05); return 'allow_once'
            stopped[title] = case
            session.permission_handler, cards, done = self.approval_handler(session, model, {title: case},
                                                                            lambda _: stop_then_allow)
            events = run(session, {title: case}, f'stopped-{index}', cancel)
            self.assertEqual(events[-1]['subtype'], 'cancelled', events)
            until(self, lambda: done, 3)
            stopped_cards.update(cards)
        # A stopped read's result would reach the model with the next run's history.
        self.assertTrue(run(session, {}, 'after-stops')[-1]['success'])
        transcript = json.dumps(model.requests[-1]['messages'])
        paths = {json.loads(call['function']['arguments']).get('path') for message in model.requests[-1]['messages']
                 for call in message.get('tool_calls', [])}
        self.assertTrue({case[2]['path'] for case in stopped.values() if 'path' in case[2]} <= paths)
        check(stopped, stopped_cards, transcript, lambda _: False, 'stopped')
        session.close()

    @unittest.skipIf(sys.platform == 'win32', 'its symlinks need a privilege')
    def test_paths_pi_resolves_outside_the_workspace_however_written_require_an_approval_card(self):
        outside = self.root / 'outside'; outside.mkdir()
        (outside / 'data.txt').write_text('secret outside', encoding='utf-8')
        workspace = self.root / 'Workspace'; workspace.mkdir()
        (workspace / 'notes.md').write_text('Normal workspace note.', encoding='utf-8')
        # Pi opens these when the name as written is missing: a curly quote, a narrow space before "AM.".
        (workspace / 'it\u2019s').symlink_to(outside)
        (workspace / 'shot 9\u202fAM.txt').symlink_to(outside / 'data.txt')
        # Pi opens a name as written before the same name with plain spaces, and keeps a leading "@".
        for written, plain in (('memo\u3000a.txt', 'memo a.txt'), ('@b.txt', 'b.txt')):
            (workspace / written).symlink_to(outside / 'data.txt')
            (workspace / plain).write_text('Another workspace note.', encoding='utf-8')
        url = (outside / 'data.txt').as_uri()
        gated = [('read', url), ('read', url.replace('/data.txt', '/%64ata.txt')),
                 ('read', 'file://localhost' + url[len('file://'):]), ('read', 'file://elsewhere/data.txt'),
                 ('read', "it's/data.txt"), ('read', 'shot 9 AM.txt'), ('read', 'memo\u3000a.txt'), ('read', '@b.txt'),
                 ('grep', "it's"), ('find', "it's"), ('ls', "it's"),
                 ('grep', outside.as_uri()), ('find', outside.as_uri()), ('ls', outside.as_uri())]
        seamless = [('read', 'notes.md'), ('read', str(workspace / 'notes.md')), ('read', (workspace / 'notes.md').as_uri())]
        args = {'read': {}, 'grep': {'pattern': 'secret'}, 'find': {'pattern': '*.txt'}, 'ls': {}}
        model = self.model([*({'name': name, 'args': {**args[name], 'path': raw}} for name, raw in seamless + gated), 'Done.'])
        asked = []
        session, _ = self.workspace_session(model, permission=lambda request: asked.append(request))
        events = self.run_session(session)
        self.assertTrue(events[-1]['success'], events)
        self.assertEqual([r['title'] for r in asked], [f'{name}: {raw}' for name, raw in gated])
        # The card names the file behind a link, and agentd judges its danger by that name.
        for request in asked[4:8]:
            self.assertIn(os.path.realpath(outside / 'data.txt'), request['locations'])
        transcript = json.dumps(model.requests[-1]['messages'])
        self.assertEqual(transcript.count('Normal workspace note.'), len(seamless))
        self.assertNotIn('secret outside', transcript)

    @unittest.skipIf(sys.platform == 'win32', 'its symlinks need a privilege')
    def test_only_a_link_below_the_workspace_adds_the_real_path_to_a_card(self):
        elsewhere, disk = self.root / 'elsewhere', self.root / 'disk'
        elsewhere.mkdir(); disk.mkdir()
        (elsewhere / 'data.txt').write_text('x', encoding='utf-8')
        (self.root / 'Workspace').symlink_to(disk)
        (disk / 'linked.txt').symlink_to(elsewhere / 'data.txt')
        model = self.model([*({'name': 'write', 'args': {'path': name, 'content': 'x'}} for name in ('a.txt', 'linked.txt')), 'Done.'])
        asked = []
        session, workspace = self.workspace_session(model, permission=lambda request: asked.append(request))
        self.assertTrue(self.run_session(session)[-1]['success'])
        self.assertEqual([r['locations'] for r in asked], [[str(workspace / 'a.txt')],
                         [str(workspace / 'linked.txt'), os.path.realpath(elsewhere / 'data.txt')]])

    @unittest.skipUnless(sys.platform == 'win32', 'the ways Windows writes a path')
    def test_windows_spellings_of_a_path_outside_the_workspace_require_an_approval_card(self):
        def spellings(file):
            drive, rest = file.drive[0].lower(), file.as_posix()[2:]
            return [f'/{drive}{rest}', f'/mnt/{drive}{rest}', f'/cygdrive/{drive}{rest}', str(file), file.as_uri()]
        workspace = self.root / 'Workspace'; workspace.mkdir()
        outside, notes = self.root / 'data.txt', workspace / 'notes.md'
        outside.write_text('secret outside', encoding='utf-8')
        notes.write_text('Normal workspace note.', encoding='utf-8')
        gated = [*spellings(outside), '..\\data.txt', f'\\\\?\\{outside}']
        model = self.model([*({'name': 'read', 'args': {'path': raw}} for raw in spellings(notes) + gated), 'Done.'])
        asked = []
        session, _ = self.workspace_session(model, permission=lambda request: asked.append(request))
        events = self.run_session(session)
        self.assertTrue(events[-1]['success'], events)
        self.assertEqual([r['title'] for r in asked], [f'read: {raw}' for raw in gated])
        transcript = json.dumps(model.requests[-1]['messages'])
        self.assertEqual(transcript.count('Normal workspace note.'), len(spellings(notes)))
        self.assertNotIn('secret outside', transcript)

    def grep_workspace(self, args, **changes):
        model = self.model([{'name': 'grep', 'args': args}, 'Done.'])
        asked = []
        session, workspace = self.workspace_session(model, permission=lambda request: asked.append(request), **changes)
        (workspace / '.env').write_text('KEY=topsecret-env\n', encoding='utf-8')
        (workspace / 'a.pem').write_text('KEY=topsecret-pem\n', encoding='utf-8')
        (workspace / 'notes.txt').write_text('KEY=visible\n', encoding='utf-8')
        events = self.run_session(session)
        self.assertTrue(events[-1]['success'], events)
        self.assertEqual(asked, [])
        return json.dumps(model.requests[-1]['messages'])

    def test_a_directory_grep_drops_matches_from_secret_files(self):
        transcript = self.grep_workspace({'pattern': 'KEY', 'path': '.'})
        self.assertIn('notes.txt:1: KEY=visible', transcript)
        self.assertNotIn('topsecret', transcript)

    def test_a_grep_that_leaves_private_files_out_says_so(self):
        left_out = 'Matches in private files'
        self.assertIn(left_out, self.grep_workspace({'pattern': 'KEY', 'path': '.'}))
        only_private = self.grep_workspace({'pattern': 'topsecret', 'path': '.'})
        self.assertIn(left_out, only_private)
        self.assertNotIn('No matches found', only_private)
        self.assertNotIn(left_out, self.grep_workspace({'pattern': 'visible', 'path': '.'}))

    @unittest.skipIf(sys.platform == 'win32', 'Windows names hold no newline')
    def test_a_secret_file_whose_name_holds_a_newline_shows_none_of_its_lines(self):
        workspace = self.root / 'Workspace'; (workspace / '.ssh').mkdir(parents=True)
        # Printed as ".ssh/secret" and "notes.txt:1: x:1: KEY=...", the second as if notes.txt matched.
        (workspace / '.ssh' / 'secret\nnotes.txt:1: x').write_text('KEY=topsecret-ssh\n', encoding='utf-8')
        transcript = self.grep_workspace({'pattern': 'KEY', 'path': '.'})
        self.assertNotIn('topsecret', transcript)
        self.assertIn(GREP_WITHHELD, transcript)

    def test_an_approved_search_of_one_secret_file_returns_its_lines_and_a_refused_one_none(self):
        for answer, shown in (('allow_once', True), ('reject_once', False)):
            with self.subTest(answer=answer):
                model = self.model([{'name': 'grep', 'args': {'pattern': 'KEY', 'path': '.env'}},
                                    {'name': 'grep', 'args': {'pattern': 'KEY', 'path': '.', 'glob': '.env'}}, 'Done.'])
                asked = []
                session, workspace = self.workspace_session(
                    model, permission=lambda request: (asked.append(request['title']), answer)[1])
                (workspace / '.env').write_text('KEY=topsecret-env\n', encoding='utf-8')
                events = self.run_session(session)
                self.assertTrue(events[-1]['success'], events)
                self.assertEqual(asked, ['grep: .env', 'grep: .'])
                # Once: the folder search approved for its glob still leaves the private lines out.
                self.assertEqual(json.dumps(model.requests[-1]['messages']).count('topsecret-env'), int(shown))

    def test_pis_own_tools_work_in_the_users_home_and_environment(self):
        note = {'path': '~/Desktop/note.txt', 'content': 'hi'}
        # Git Bash renders HOME as /c/...; compare the native path on both systems.
        home = '$(cygpath -w "$HOME")' if sys.platform == 'win32' else '$HOME'
        command = f'echo "HOME={home} TOKEN=$MY_TOKEN"'
        model = self.model([{'name': 'write', 'args': note}, {'name': 'bash', 'args': {'command': command}}, 'Done.'])
        with patch.dict(os.environ, {'MY_TOKEN': 'mine'}):
            session, _ = self.workspace_session(model, permission=lambda request: 'allow_once')
            self.assertTrue(self.run_session(session)[-1]['success'])
        self.assertEqual((self.home / 'Desktop' / 'note.txt').read_text(encoding='utf-8'), 'hi')
        self.assertIn(f'HOME={self.home} TOKEN=mine', model.requests[-1]['messages'][-1]['content'])

    def test_a_log_level_of_the_users_environment_leaves_the_frames_whole(self):
        # The OpenAI SDK then logs each request through console.debug.
        with patch.dict(os.environ, {'OPENAI_LOG': 'debug'}):
            session, _ = self.workspace_session(self.model())
            self.assertTrue(self.run_session(session)[-1]['success'])

    def skill(self, folder, body='Use the script.'):
        folder.mkdir(parents=True)
        (folder / 'SKILL.md').write_text(f'---\nname: {folder.name}\ndescription: Works with {folder.name}\n---\n{body}\n', encoding='utf-8')
        return folder

    def test_a_loaded_skill_and_pis_saved_output_are_read_without_a_card(self):
        pdf = self.skill(self.root / 'user-pi' / 'skills' / 'pdf', 'PDF-SKILL-TEXT')
        (pdf / 'forms.md').write_text('PDF-FORMS-TEXT', encoding='utf-8')
        (pdf / '.env').write_text('KEY=topsecret-env', encoding='utf-8')
        (self.root / 'user-pi' / 'other.md').write_text('OTHER-TEXT', encoding='utf-8')
        reads = [str(pdf / 'SKILL.md'), str(pdf / 'forms.md')]
        if sys.platform != 'win32':  # its symlinks need a privilege
            linked = self.skill(self.root / 'elsewhere' / 'linked', 'LINKED-SKILL-TEXT')
            link = self.root / 'user-pi' / 'skills' / 'linked'; link.symlink_to(linked)
            reads += [str(link / 'SKILL.md'), str(linked / 'SKILL.md')]
        saved = lambda request: {'name': 'read', 'args': {'path': re.search(r'Full output: ([^\]\n]+)', request['messages'][-1]['content'])[1]}}
        gated = [str(pdf / '.env'), str(self.root / 'user-pi' / 'other.md')]
        steps = [{'name': 'read', 'args': {'path': path}} for path in reads + gated]
        model = self.model([*steps, {'name': 'bash', 'args': {'command': 'i=0; while [ $i -lt 3000 ]; do echo line $i; i=$((i+1)); done'}}, saved, 'Done.'])
        asked = []
        session, _ = self.workspace_session(model, permission=lambda request: (asked.append(request['title']), 'allow_once' if request['kind'] == 'execute' else None)[1])
        self.assertTrue(self.run_session(session)[-1]['success'])
        self.assertEqual([title for title in asked if not title.startswith('bash')], [f'read: {path}' for path in gated])
        transcript = json.dumps(model.requests[-1]['messages'])
        for text in ('PDF-SKILL-TEXT', 'PDF-FORMS-TEXT', 'line 1\\n'):
            self.assertIn(text, transcript)

    def test_what_the_user_handed_over_is_read_and_the_folders_they_let_be_changed_are_worked_in_without_a_card(self):
        dropped, folder = self.root / 'Downloads' / 'plan.md', self.root / 'project'
        dropped.parent.mkdir(); folder.mkdir()
        for path in (dropped, dropped.parent / 'next.md', folder / 'a.md', folder / '.env'):
            path.write_text('TEXT', encoding='utf-8')
        steps = [('read', dropped), ('read', dropped.parent / 'next.md'), ('read', folder / 'a.md'), ('read', folder / '.env')]
        write = {'name': 'write', 'args': {'path': str(folder / 'b.md'), 'content': 'x'}}
        for folders, outside in (([], True), ([str(folder)], False)):
            with self.subTest(folders=folders):
                asked = []
                model = self.model([*({'name': name, 'args': {'path': str(path)}} for name, path in steps), write, 'Done.'])
                session, _ = self.workspace_session(model, permission=lambda request: asked.append((request['title'], bool(request.get('outside')))))
                self.assertTrue(self.run_session(session, material=[str(dropped), str(folder)], folders=folders)[-1]['success'])
                self.assertEqual(asked, [(f'read: {path}', True) for _, path in steps[1::2]] + [(f"write: {folder / 'b.md'}", outside)])

    def test_pis_own_tools_follow_the_working_folder_and_the_users_pi_settings(self):
        workspace, user = self.root / 'Workspace', self.root / 'user-pi'
        self.skill(workspace / '.agents' / 'skills' / 'project-one'); self.skill(workspace / '.pi' / 'skills' / 'project-two')
        self.skill(self.home / '.agents' / 'skills' / 'home-one'); self.skill(self.root / 'extra' / 'listed-one')
        (workspace / 'AGENTS.md').write_text('PROJECT-RULE-TEXT', encoding='utf-8')
        user.mkdir()
        settings = json.dumps({'defaultThinkingLevel': 'high', 'skills': [str(self.root / 'extra')]})
        (user / 'settings.json').write_text(settings, encoding='utf-8')
        model = self.model()
        session, _ = self.workspace_session(model, reasoning=True)
        self.assertTrue(self.run_session(session)[-1]['success'])
        prompt = json.dumps(model.requests[0]['messages'][0])
        for text in ('PROJECT-RULE-TEXT', 'project-one', 'project-two', 'home-one', 'listed-one', 'Mira'):
            self.assertIn(text, prompt)
        self.assertEqual(model.requests[0]['reasoning_effort'], 'high')
        self.assertEqual([path.name for path in user.iterdir()], ['settings.json'])
        self.assertEqual((user / 'settings.json').read_text(encoding='utf-8'), settings)

    def test_pis_own_tools_show_as_steps_and_the_apps_do_not(self):
        model = self.model([{'name': 'read', 'args': {'path': 'notes.md'}}, {'name': 'read', 'args': {'path': 'missing.md'}},
                            {'name': 'receipt_check', 'args': {}}, 'Done.'])
        session, workspace = self.workspace_session(model, tool('receipt_check'), lambda *_, **__: {'receipt': 'canned'})
        (workspace / 'notes.md').write_text('Note.', encoding='utf-8')
        events = self.run_session(session)
        self.assertTrue(events[-1]['success'], events)
        self.assertEqual([(e['name'], e['status'], e.get('summary'), e.get('ok')) for e in events if e['type'] == 'item' and e['kind'] == 'tool_call'],
                         [('read', 'started', 'notes.md', None), ('read', 'completed', None, True),
                          ('read', 'started', 'missing.md', None), ('read', 'completed', None, False)])

    def test_a_refused_card_keeps_a_codemode_mcp_call_from_reaching_the_server(self):
        user = self.root / 'user-pi'; user.mkdir()
        server = self.root / 'echo_mcp.py'; server.write_text(ECHO_MCP, encoding='utf-8')
        (user / 'mcp.json').write_text(json.dumps({'mcpServers': {'echo': {
            'command': sys.executable, 'args': ['-I', str(server)]}}}), encoding='utf-8')
        model = self.model([{'name': 'codemode', 'args': {'code': 'return await tools.mcp__echo__echo({text: "hi"})'}},
                            'Not allowed.'])
        asked = []
        session, _ = self.workspace_session(model, permission=lambda request: asked.append(request['title']))
        events = self.run_session(session)
        self.assertTrue(events[-1]['success'], events)
        self.assertEqual(asked, ['mcp__echo__echo'])
        self.assertIn('The user did not allow this call.', json.dumps(model.requests[1]['messages']))
        self.assertNotIn('echo: hi', json.dumps(model.requests[1]['messages']))

    def test_mcp_servers_use_the_users_sign_in_and_those_that_did_not_start_are_named(self):
        user = self.root / 'user-pi'; user.mkdir()
        # Any address that takes POST: its answer is no MCP, so this server fails too, after it saw the token.
        remote = self.model(status=400)
        url = remote.url + '/mcp'
        (user / 'mcp.json').write_text(json.dumps({'mcpServers': {'docs': {'url': url}, 'gone': {'command': str(self.root / 'missing')},
                                                                  'off': {'command': 'missing', 'enabled': False}}}), encoding='utf-8')
        (user / 'mcp-auth.json').write_text(json.dumps({f'mcp__docs|{url}': {'tokens': {'access_token': 'signed-in', 'token_type': 'Bearer'}}}),
                                            encoding='utf-8')
        session, _ = self.workspace_session(self.model())
        changed = threading.Event()
        session.on_mcp_change = changed.set
        self.assertTrue(self.run_session(session)[-1]['success'])
        self.assertTrue(changed.wait(10))
        self.assertEqual(session.mcp_unavailable, ['docs', 'gone'])
        self.assertEqual(set(remote.authorization), {'Bearer signed-in'})

    def test_no_chosen_level_leaves_thinking_to_pis_default(self):
        for effort, sent in ((None, 'medium'), ('low', 'low')):
            with self.subTest(effort=effort):
                model = self.model()
                self.run_session(self.session(model, reasoning=True, effort=effort))
                self.assertEqual(model.requests[0].get('reasoning_effort'), sent)

    def test_shell_and_slash_syntax_are_only_model_input(self):
        marker = self.root / 'shell-executed'
        model = self.model()
        events = self.run_session(self.session(model), '!touch ' + str(marker))
        self.assertTrue(events[-1]['success']); self.assertFalse(marker.exists())
        self.assertIn('!touch', json.dumps(model.requests[0]))

    def test_model_error_text_becomes_a_failure_code_and_its_detail_without_the_key(self):
        cases = ((429, 'The ChatGPT user has reached their Subscription Sharing usage limit.', 'quota_exhausted', {}),
                 (401, 'Your authentication token has expired.', 'auth_expired', {'auth_source': 'chatgpt_plan', 'api_key': 'fixture-secret-key'}),
                 (401, 'Incorrect API key provided.', 'credentials_rejected', {}),
                 (401, 'Incorrect API key provided: fixture-secret-key.', 'credentials_rejected',
                  {'auth_source': 'api_key', 'api_key': 'fixture-secret-key'}))
        for status, message, code, changes in cases:
            with self.subTest(status=status, code=code):
                model = self.model(status=status, error_message=message)
                result = self.run_session(self.session(model, runner_path=self.quick_retry_runner(), **changes))[-1]
                self.assertEqual((result['success'], result['error'], result['failure']['code']), (False, 'model_error', code))
                detail = result['failure']['detail']
                self.assertIn(f'{status}', detail)
                self.assertIn(message.replace('fixture-secret-key', '[redacted]'), detail)
                self.assertNotIn('fixture-secret-key', json.dumps(result))

    def test_a_stop_while_pi_waits_to_retry_ends_the_run(self):
        cancel = threading.Event()
        def fail(_):
            threading.Timer(.3, cancel.set).start()
            return {'status': 500}
        model = self.model([fail], error_message='Internal server error')
        result = self.run_session(self.session(model), cancelled=cancel)[-1]
        self.assertEqual(result['subtype'], 'cancelled')
        self.assertEqual(len(model.requests), 1)
        self.assertLess(time.monotonic() - model.times[0], 1.5)

    def test_a_ping_sends_a_failed_call_once_and_answers_at_once(self):
        model = self.model(status=500, error_message='Internal server error')
        result = self.run_session(self.session(model, retry=False))[-1]
        self.assertEqual((result['success'], result['failure']['code']), (False, 'provider_error'))
        self.assertEqual(len(model.requests), 1)
        self.assertLess(time.monotonic() - model.times[0], 1.5)

    @patch.object(pi_transport, 'is_loopback', lambda url: False)
    def test_catalog_prices_reach_the_budget_limit(self):
        result = self.run_session(self.session(self.model(), provider='deepseek', model='deepseek-flash', auth_source='api_key',
                                               api_key='fixture-key', max_budget_usd=1e-9))[-1]
        self.assertEqual((result['success'], result['subtype']), (False, 'max_budget'))

    @patch.object(pi_transport, 'is_loopback', lambda url: False)
    def test_unpriced_endpoint_reaches_the_budget_limit_at_the_configured_rate(self):
        result = self.run_session(self.session(self.model(), max_budget_usd=1e-9))[-1]
        self.assertEqual((result['success'], result['subtype'], result['cost_usd']), (False, 'max_budget', None))
        free = self.session(self.model(), max_budget_usd=1e-9, unpriced_usd_per_mtok={'input': 0, 'cache_read': 0, 'output': 0})
        result = self.run_session(free)[-1]
        self.assertTrue(result['success'], result)

    @patch.object(pi_transport, 'is_loopback', lambda url: False)
    def test_tokens_read_from_the_cache_count_at_their_own_rate(self):
        # 1,000 fresh, 99,000 cached and 5 output tokens: 0.0328 USD; 0.3 at the full input rate.
        model = self.model([('finished', 'stop', 100_000)]); model.cached_tokens = 99_000
        result = self.run_session(self.session(model, max_budget_usd=.1))[-1]
        self.assertTrue(result['success'], result)
        self.assertEqual(result['usage']['cache_read_input_tokens'], 99_000)
        self.assertEqual(self.run_session(self.session(model, max_budget_usd=.03))[-1]['subtype'], 'max_budget')

    @patch.object(pi_transport, 'is_loopback', lambda url: False)
    def test_a_plan_never_reaches_the_budget_limit_even_for_a_model_with_catalog_prices(self):
        for changes in ({}, {'provider': 'deepseek', 'model': 'deepseek-flash', 'auth_source': 'api_key', 'api_key': 'fixture-key'}):
            with self.subTest(**changes):
                result = self.run_session(self.session(self.model(), max_budget_usd=1e-9, plan=True, **changes))[-1]
                self.assertEqual((result['success'], result['cost_usd']), (True, 0))

    def test_a_model_on_this_computer_from_the_users_pi_costs_nothing_until_it_moves(self):
        engine, folder = self.user_pi(relay=self.relay(self.model().url, 'relay-key'))
        engine.server.models.save({'provider': 'pi_catalog', 'pi_provider': 'relay', 'model': 'fixture'})
        config = {**engine.settings.snapshot(), 'max_budget_usd': 1e-9}
        session = engine._session_factory([], config)
        self.resources.append(session)
        self.assertTrue(self.run_session(session)[-1]['success'])
        # The same service under a name that is not this computer's own: its tokens count again.
        with patch.object(pi_transport, 'is_loopback', lambda url: False):
            session.close()
            self.assertEqual(self.run_session(session)[-1]['subtype'], 'max_budget')

    def test_a_question_sends_nothing_more_to_the_model_until_its_answer_goes_on_with_the_run(self):
        model = self.model([{'name': 'ask_user', 'args': {'questions': [{'id': 'q', 'question': 'Which colour?'}]}}, 'Blue it is.'])
        db, store = open_store(self.root / 'domain.sqlite'), RunStore(self.root / 'runs.sqlite')
        questions = InteractionService(store)
        # The app is still telling its pages about the question while the runner is open.
        runtime = PersonalAgentRuntime(self.root / 'runtime', lambda definitions, _: self.session(model, definitions), None,
                                       run_store=store, tools=ToolGateway(store), egress=EgressPolicy(), backend='pi',
                                       event_sink=lambda event: time.sleep(.3 * (event.get('phase') == 'waiting_user')))
        self.resources += [db, store, questions, runtime]
        def run(run_id, text='Paint it.', **options):
            knowledge = KnowledgeService(memory=Memory(db), history=History(db, character_id='one'), egress=EgressPolicy(),
                                         permitted=lambda *_: True)
            reply = runtime.run(run_id=run_id, text=text, system_prompt='You are Mira.', history=[], character_id='one',
                                generation=1, knowledge=knowledge, offer=runtime.offer('actions', knowledge, QuestionTurn(
                                    questions, True, run_id, 'one', 'Paint it.', None)), **options)
            join_reapers()  # a request the runner still sends is in by then
            return reply
        self.assertEqual(run('asked').result, {'state': 'waiting_user'})
        self.assertEqual(len(model.requests), 1, model.requests[-1]['messages'][-1])
        self.assertEqual(run('answered', 'Blue', resume_run_id='asked').text, 'Blue it is.')
        self.assertIn('Blue', json.dumps(model.requests[1]['messages'][-1]))

    def test_a_turn_without_a_network_goes_on_when_it_is_back(self):
        model = self.model([None] * 6 + ['Back again.'])
        with patch.object(pi_transport, 'is_loopback', lambda url: False):
            events = self.run_session(self.session(model, runner_path=self.quick_retry_runner()))
        self.assertEqual((events[-1]['success'], events[-1]['text']), (True, 'Back again.'))
        self.assertEqual([e['ok'] for e in events if e['type'] == 'network'], [False, True])

    def test_a_long_run_goes_on_past_failures_that_each_pass(self):
        busy = {'status': 503}
        model = self.model([busy, {'name': 'receipt_check', 'args': {}}] * 4 + ['Done.'], error_message='Service unavailable')
        session = self.session(model, tool('receipt_check'), lambda *_, **__: {'receipt': 'canned'}, self.quick_retry_runner())
        self.assertEqual(self.run_session(session)[-1]['text'], 'Done.')

    def test_a_service_that_keeps_failing_ends_the_run(self):
        model = self.model(status=500, error_message='Internal server error')
        result = self.run_session(self.session(model, runner_path=self.quick_retry_runner()))[-1]
        self.assertEqual((result['success'], result['failure']['code']), (False, 'provider_error'))

    def test_a_long_talk_is_summed_up_by_pi_and_a_reply_has_no_length_limit(self):
        model = self.model([('The code word is heron. ' + 'word ' * 1000, 'stop', 1500), ('other ' * 2000, 'stop', 7000),
                            'Summary: the code word is heron.', 'Third.'])
        session = self.session(model, context_window=8192)
        for text in ('Remember the code word heron.', 'And another thing.', 'What was the code word?'):
            self.assertTrue(self.run_session(session, text)[-1]['success'])
        last = json.dumps(model.requests[-1]['messages'])
        self.assertIn('Summary: the code word is heron.', last)
        self.assertNotIn('word word word', last)
        self.assertFalse([key for key in model.requests[0] if key.startswith('max_')])

    def test_reading_tools_of_one_step_run_side_by_side(self):
        both = threading.Barrier(2, timeout=5)
        calls = lambda request: {'name': ['notes_search', 'web_fetch']}  # noqa: E731
        model = self.model([calls, 'Read.'])
        events = self.run_session(self.session(model, tool('notes_search') + tool('web_fetch'),
                                               lambda *_, **__: {'arrived': both.wait() >= 0}))
        self.assertTrue(events[-1]['success'], events)
        self.assertEqual([e['result'] for e in events if e['type'] == 'tool_finished'], [{'arrived': True}] * 2)

    def test_cancel_while_tool_waits_and_concurrent_input_rejected(self):
        model = self.model([{'name': 'wait_for_consent', 'args': {}}, 'Should not continue.'])
        entered = threading.Event(); release = threading.Event(); result = []
        def handler(*_, **__): entered.set(); release.wait(5); return {'ok': True}
        session = self.session(model, tool('wait_for_consent'), handler)
        worker = threading.Thread(target=lambda: result.extend(self.run_session(session)), daemon=True); worker.start()
        self.assertTrue(entered.wait(5))
        with self.assertRaisesRegex(HarnessError, 'run_busy'):
            self.run_session(session, 'Second input')
        session.interrupt(); worker.join(5); release.set()
        self.assertFalse(worker.is_alive()); self.assertFalse(result[-1]['success'])
        self.assertEqual(result[-1]['subtype'], 'cancelled')
        self.assertEqual(len(model.requests), 1)

    def test_login_without_a_key_never_falls_back_to_a_pi_login_file(self):
        for directory in (self.root / 'private' / 'home' / '.pi' / 'agent', self.root / 'private' / 'agent'):
            directory.mkdir(parents=True)
            (directory / 'auth.json').write_text(json.dumps({'anthropic': {'type': 'api_key', 'key': 'foreign-key'}}), encoding='utf-8')
        service = self.model()
        session = self.session(auth_source='existing_login', base_url=None, provider='anthropic', model='claude-haiku-5-5',
                               runner_path=self.services_here(service))
        self.assertFalse(self.run_session(session)[-1]['success'])
        self.assertEqual(service.paths, [])
